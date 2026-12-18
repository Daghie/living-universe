# LU Corp UI v2: our own corp window, beside Tokeiito's LU Corp window. Python 2.7: it runs inside the
# EVE client. Sent at login through clientDelivery as its own module (luCorpUi/server.js); server.js puts
# LU_CORP_UI_MODE (ours) above this file. In mode ours it takes over the one LU Corp Neocom button (same id,
# label and icon; Tokeiito's corpWindow.py is not sent then), and LU Command's Corp button and /lucommand corp open it too (client/luCommandCorpStandIn.py). It calls only the
# luCorpUi service. Pages: Overview, Members, Operations. Keep this file ASCII.

import json

LU_CORP_UI_NEOCOM_ID = 'LuCorp'
LU_CORP_UI_BUTTON_LABEL = 'LU Corp'
LU_CORP_UI_WINDOW_ID = 'LuCorpUiConsole'
LU_CORP_UI_TITLE = 'LU Corp v2'
LU_CORP_UI_ICON = 'res:/ui/texture/windowicons/corporation.png'
LU_CORP_UI_OPEN_EVENT = 'OnLuCorpUiOpen'
LU_CORP_UI_POLL_MS = 10000
LU_CORP_UI_PAGES = (('overview', 'Overview'), ('members', 'Members'), ('where', 'Where'), ('operations', 'Operations'), ('settings', 'Settings'))
LU_CORP_UI_QUICK_TYPES = (('Fleet', 'fleet'), ('Mining', 'mining'), ('Roam', 'roam'))
LU_CORP_UI_MAX_PICKED = 40
LU_CORP_UI_OP_TYPES = (('Mining', 'mining'), ('Fleet', 'fleet'), ('Roam', 'roam'))
LU_CORP_UI_CALLABLE = ('draft', 'scheduled')
LU_CORP_UI_RECALLABLE = ('rallying', 'running')

UI_DIM = '0xff8a939c'
UI_GOOD = '0xff6fd08c'
UI_WARN = '0xffe8b33a'
UI_BAD = '0xffff6b6b'
UI_ACCENT = '0xff4fb3ff'
UI_TONES = {'good': UI_GOOD, 'warn': UI_WARN, 'bad': UI_BAD, 'accent': UI_ACCENT}
UI_LINE_RGBA = (1.0, 1.0, 1.0, 0.08)
UI_NAV_RGBA = (0.05, 0.06, 0.07, 0.9)
UI_PICKED_RGBA = (0.31, 0.70, 1.0, 0.18)

try:
    _UI_TEXT_TYPE = unicode
except NameError:
    _UI_TEXT_TYPE = str


def ui_escape(value):
    shown = value if isinstance(value, _UI_TEXT_TYPE) else str(value)
    return shown.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def ui_colored(color, value):
    return '<color=%s>%s</color>' % (color, value)


def ui_dim(value):
    return ui_colored(UI_DIM, value)


def ui_tone(tone, value):
    return ui_colored(UI_TONES[tone], value) if tone in UI_TONES else value


def ui_duration(seconds):
    try:
        seconds = int(seconds)
    except Exception:
        return '-'
    if seconds < 60:
        return '%ds' % seconds
    if seconds < 3600:
        return '%dm' % (seconds // 60)
    return '%dh %02dm' % (seconds // 3600, (seconds % 3600) // 60)


# ---- pure helpers (no client modules; tests/luCorpUiClient.test.js runs them in python3) ----

def ui_reason_groups(refused):
    # [(reason, count, names)] most common first, from a refused list (an "N offline" row counts N).
    groups = {}
    order = []
    for entry in refused or []:
        reason = entry.get('reason') or 'unknown'
        if reason not in groups:
            groups[reason] = [0, []]
            order.append(reason)
        count = int(entry.get('count') or 1)
        groups[reason][0] += count
        if not entry.get('count') and entry.get('name'):
            groups[reason][1].append(entry.get('name'))
    rows = [(reason, groups[reason][0], groups[reason][1]) for reason in order]
    rows.sort(key=lambda row: -row[1])
    return rows


def ui_doing_counts(members):
    # {doing key: count} over the members.
    counts = {}
    for member in members or []:
        key = (member.get('doing') or {}).get('key') or 'idle'
        counts[key] = counts.get(key, 0) + 1
    return counts


def ui_needs(corp):
    # What stops the corp from working, as (tone, words) lines: the empty state names its blocker.
    corp = corp or {}
    members = corp.get('members') or []
    needs = []
    home = corp.get('home')
    if not home:
        needs.append(('bad', 'No HQ station: set a corp HQ in the EVE corporation window.'))
    elif not home.get('hasOffice'):
        needs.append(('warn', 'No office at the HQ (%s): rent one there; the corp hangar lives in it.' % home.get('stationName')))
    if not members:
        needs.append(('warn', 'No NPC members yet. Recruitment is not in LU Corp v2 yet: with the Sandbox switch '
                              'at tokeiito, use the LU Corp window\'s Recruitment page.'))
    shipless = [member for member in members if not member.get('ship')]
    if shipless:
        needs.append(('warn', '%d member(s) have no ship, so no op can take them. Ships come from corp industry: '
                              'saved [Auto Corp] fits, an office and ISK.' % len(shipless)))
    warned = [member for member in members if member.get('warnings')]
    if warned:
        needs.append(('warn', '%d member(s) need a fit or plan saved (see Members).' % len(warned)))
    offline = [member for member in members if member.get('online') == 'offline']
    if members and len(offline) == len(members):
        needs.append(('accent', 'Every member is offline right now; an op called now gets nobody.'))
    return needs


def ui_member_system(member, op_systems):
    # Where a member is now: its op's staging, where it travels to, else its home system.
    doing = member.get('doing') or {}
    if doing.get('opID') and op_systems.get(doing.get('opID')):
        return op_systems.get(doing.get('opID'))
    movement = member.get('movement') or {}
    if movement.get('toSystemID'):
        return movement.get('toSystemID')
    return member.get('homeSystemID') or 0


def ui_member_places(corp):
    # [(systemID, [members])], most members first: option B, members by where they are.
    corp = corp or {}
    op_systems = {}
    for op in (corp.get('ops') or {}).get('ops') or []:
        op_systems[op.get('opID')] = (op.get('staging') or {}).get('solarSystemID')
    places = {}
    for member in corp.get('members') or []:
        places.setdefault(ui_member_system(member, op_systems), []).append(member)
    rows = list(places.items())
    rows.sort(key=lambda row: (-len(row[1]), row[0]))
    return rows


# Settings page (hangar divisions, wallets, blueprint fund, blocked-job mail). The server never refuses a mix
# (owner order 57): it sends warning codes, and these are their words.
UI_DIVISION_ROLES = (('industry', 'Industry (job inputs; surplus is sold from it)'), ('blueprints', 'Blueprints'),
                     ('assets', 'Assets (ships, modules)'), ('consumables', 'Consumables (ammo, fuel)'),
                     ('trade', 'Trade goods (offered for sale; 0 = off)'))
UI_WALLET_ROLES = (('jobFees', 'Job install fees'), ('wages', 'Wages'), ('reprocessTax', 'Reprocessing tax the corp funds'),
                   ('opPayouts', 'Op bounties and loot (money in)'), ('taxIncome', 'Corp tax on idle income (money in)'))
UI_WARNING_WORDS = {
    'INDUSTRY_SHARED_STOCK': 'Industry shares a division with ships, ammo or goods: jobs use everything in it as inputs, and surplus sales can sell it.',
    'TRADE_SHARED': 'The Trade division shares a division with another function: everything in it is offered for sale, and project hand-ins skip that division.',
    'ALL_ONE_DIVISION': 'Every function uses one division: blueprints, ships, stock and goods are mixed. Check Selling and Surplus before you rely on it.',
    'WALLET_ONE_FOR_ALL': 'Every payment uses one wallet: a big job can use ISK you meant for something else.',
    'WALLET_IS_FUND': 'A function pays from the wallet the Blueprint Fund sets its ISK aside in: the fund and that payment share the same ISK.',
}


def ui_division_step(value, delta, low, high):
    return max(low, min(high, int(value or 0) + delta))


def ui_wallet_name(key):
    key = int(key or 1000)
    return 'Master wallet' if key == 1000 else 'Division %d' % (key - 999)


def ui_fund_name(division):
    division = int(division or 0)
    return 'Master wallet (nothing set aside)' if division == 1 else 'Division %d' % division


def ui_warning_words(code):
    return UI_WARNING_WORDS.get(code) or ('Check the Settings: %s.' % code)


def ui_op_line(op):
    staging = op.get('staging') or {}
    slots = op.get('slots') or []
    used = sum(int(slot.get('used') or 0) for slot in slots)
    size = sum(int(slot.get('size') or 0) for slot in slots)
    where = staging.get('systemName') or str(staging.get('solarSystemID') or '?')
    return '%s %s - %s, %s, %d/%d' % (op.get('type') or 'op', '#%s' % op.get('serial'), op.get('status'), where, used, size)


def install(sm, session, is_ready):
    import blue
    import uthread
    import carbonui
    from carbonui import uiconst as C
    from carbonui.primitives.container import Container
    from carbonui.control.window import Window
    from carbonui.control.scrollContainer import ScrollContainer
    from carbonui.control.button import Button
    from carbonui.button.const import ButtonVariant
    from carbonui.control.combo import Combo
    from carbonui.control.singlelineedits.singleLineEditText import SingleLineEditText
    from eve.client.script.ui.control.eveLabel import EveLabelSmall, EveLabelMedium, EveLabelLarge
    COMPACT = carbonui.Density.COMPACT

    def remote(method, payload=None):
        service = sm.RemoteSvc('luCorpUi')
        if payload is None:
            return json.loads(getattr(service, method)())
        return json.loads(getattr(service, method)(json.dumps(payload)))

    def say(message):
        try:
            sm.GetService('logger').SayMessage(message, 'notify')
        except Exception:
            pass

    def label(parent, value, cls=EveLabelSmall, **attributes):
        attributes.setdefault('state', C.UI_DISABLED)
        attributes.setdefault('align', C.TOTOP)
        return cls(parent=parent, text=value, **attributes)

    def row(parent, height=22, padTop=0):
        return Container(parent=parent, align=C.TOTOP, height=height, padTop=padTop, state=C.UI_PICKCHILDREN)

    # A fixed-width column of a row, its text on one line.
    def cell(parent, value, width):
        holder = Container(parent=parent, align=C.TOLEFT, width=width, padRight=8, clipChildren=True, state=C.UI_DISABLED)
        return label(holder, value, align=C.CENTERLEFT, maxLines=1)

    def button(parent, caption, func, args=(), enabled=True, primary=False, align=C.TOLEFT):
        variant = ButtonVariant.PRIMARY if primary else ButtonVariant.NORMAL
        widget = Button(parent=parent, align=align, padRight=6, label=caption, func=func, args=args,
                        variant=variant, density=COMPACT)
        if not enabled:
            widget.enabled = False
        return widget

    def heading(parent, caption, padTop=12):
        label(parent, '<b>%s</b>' % ui_escape(caption), EveLabelMedium, padTop=padTop, padBottom=4)
        Container(parent=parent, align=C.TOTOP, height=1, bgColor=UI_LINE_RGBA, padBottom=6, state=C.UI_DISABLED)

    # carbonui keeps weak references to callbacks: a strong one has to live on the widget.
    class Hook(object):
        def __init__(self, func):
            self.func = func

        def Call(self, *args):
            self.func(*args)

    class LuCorpUiWindow(Window):
        default_windowID = LU_CORP_UI_WINDOW_ID
        default_caption = LU_CORP_UI_TITLE
        default_iconNum = LU_CORP_UI_ICON
        default_width = 980
        default_height = 680
        default_minSize = (720, 480)
        default_scope = C.SCOPE_INGAME

    class NeocomButton(object):
        # A fixed Neocom button (never written into the saved layout), as LU Command's.
        def __init__(self, service, extension, button_classes, button_class):
            self.service = service
            self.extension = extension
            self.button_classes = button_classes
            self.button_class = button_class
            button_classes[LU_CORP_UI_NEOCOM_ID] = button_class
            self.ensure()

        def registered(self):
            return self.extension in (getattr(self.service, '_fixedButtonExtensions', None) or ())

        def ensure(self):
            try:
                if not self.registered():
                    self.service.RegisterFixedButtonExtension(self.extension)
            except Exception:
                pass

        def remove(self):
            try:
                if self.registered():
                    self.service.UnregisterFixedButtonExtension(self.extension)
            except Exception:
                pass
            if self.button_classes.get(LU_CORP_UI_NEOCOM_ID) is self.button_class:
                del self.button_classes[LU_CORP_UI_NEOCOM_ID]

    class Controller(object):
        __notifyevents__ = [LU_CORP_UI_OPEN_EVENT, 'OnSessionChanged']

        def __init__(self):
            self.active = True
            self.neocom = None
            self.registered = []
            self.page = 'overview'
            self.corp = None
            self.message = None
            # The last refresh's refusal or failure, drawn above the page (None when the last read worked).
            self.error = None
            self.busy = False
            self.polling = False
            self.window_ref = None
            self.main = None
            self.frame = None
            self.scroll = None
            self.positions = {}
            self.built_page = None
            self.nav = None
            self.head = None
            self.name_edit = None
            self.new_type = 'mining'
            self.new_name = ''
            # Option C-lite: members picked on the Where page and the op type to send them as.
            self.picked = set()
            self.quick_type = 'fleet'
            self.quick_system = None

        # ---- lifecycle ----
        def usable(self):
            try:
                return self.active and is_ready()
            except Exception:
                return False

        def OnLuCorpUiOpen(self, *args):
            if self.usable():
                uthread.new(self.open)

        def OnSessionChanged(self, *args):
            if self.neocom is not None:
                self.neocom.ensure()

        def dispose(self):
            self.active = False
            if self.neocom is not None:
                self.neocom.remove()
                self.neocom = None
            for event in list(self.registered):
                try:
                    sm.UnregisterForNotifyEvent(self, event)
                except Exception:
                    pass
            self.registered = []
            try:
                LuCorpUiWindow.CloseIfOpen()
            except Exception:
                pass

        # ---- window ----
        def window(self):
            try:
                return LuCorpUiWindow.GetIfOpen()
            except Exception:
                return None

        def open(self):
            if not self.usable():
                return
            wnd = self.window()
            if wnd is None:
                wnd = LuCorpUiWindow.Open()
            else:
                try:
                    wnd.Maximize()
                except Exception:
                    pass
            if self.window_ref is not wnd:
                self.window_ref = wnd
                self.build_frame(wnd)
            self.render()
            if not self.polling:
                self.polling = True
                uthread.new(self.poll)

        def gone(self):
            wnd = self.window_ref
            return wnd is None or getattr(wnd, 'destroyed', True)

        def poll(self):
            try:
                waited = LU_CORP_UI_POLL_MS
                while self.usable() and not self.gone():
                    if waited >= LU_CORP_UI_POLL_MS:
                        waited = 0
                        self.fetch()
                    blue.pyos.synchro.SleepWallclock(1000)
                    waited += 1000
            finally:
                self.polling = False

        def fetch(self):
            try:
                reply = remote('GetCorp')
            except Exception as error:
                reply = {'success': False, 'message': 'The request failed: %s' % error}
            if reply.get('success') is True:
                self.corp = reply.get('corp')
                self.message = reply.get('message')
                self.error = None
            else:
                self.error = reply.get('message') or 'Refused.'
                self.message = self.error
            if not self.typing():
                self.render()

        def typing(self):
            try:
                from carbonui.uicore import uicore
                edit = self.name_edit
                return edit is not None and not edit.destroyed and uicore.registry.GetFocus() is edit
            except Exception:
                return False

        def go(self, page):
            self.page = page
            self.render()

        def act(self, method, payload):
            if self.busy:
                return
            self.busy = True
            uthread.new(self.do_act, method, payload)

        def do_act(self, method, payload):
            try:
                try:
                    reply = remote(method, payload)
                except Exception as error:
                    reply = {'success': False, 'message': 'The request failed: %s' % error}
                ok = reply.get('success') is True and reply.get('ok')
                message = ui_escape(reply.get('message') or ('Done.' if ok else 'Refused.'))
                say(message if ok else ui_colored(UI_BAD, message))
            finally:
                self.busy = False
            self.fetch()

        # ---- drawing ----
        def build_frame(self, wnd):
            content = wnd.content
            self.head = Container(parent=content, align=C.TOTOP, height=44, state=C.UI_PICKCHILDREN)
            Container(parent=content, align=C.TOTOP, height=1, bgColor=UI_LINE_RGBA, state=C.UI_DISABLED)
            self.nav = Container(parent=content, align=C.TOLEFT, width=150, bgColor=UI_NAV_RGBA, state=C.UI_PICKCHILDREN)
            self.frame = Container(parent=content, align=C.TOALL, padding=(14, 10, 14, 6), state=C.UI_PICKCHILDREN)
            self.scroll = None

        def render(self):
            try:
                if self.gone() or self.frame is None:
                    return
                self.draw_head()
                self.draw_nav()
                # One scroll per draw; its position is kept per page across the 10 s refresh.
                if self.scroll is not None and not self.scroll.destroyed and self.built_page:
                    self.positions[self.built_page] = self.scroll.GetPositionVertical()
                self.frame.Flush()
                self.name_edit = None
                self.scroll = ScrollContainer(parent=self.frame, align=C.TOALL)
                self.main = self.scroll
                self.built_page = self.page
                corp = self.corp
                if self.error and corp:
                    # Data from the last good read stays, marked as not current.
                    label(self.main, ui_tone('bad', 'Not refreshed: %s' % ui_escape(self.error)), padBottom=6)
                if not corp:
                    label(self.main, ui_escape(self.message or 'Loading...'), EveLabelMedium, padTop=8)
                    return
                getattr(self, 'page_' + self.page, self.page_overview)(corp)
                position = self.positions.get(self.page)
                if position:
                    self.scroll.ScrollToVertical(position)
            except Exception as error:
                say(ui_colored(UI_BAD, 'LU Corp v2 could not draw: %s' % ui_escape(error)))

        def draw_head(self):
            self.head.Flush()
            corp = self.corp or {}
            title = '<b>%s</b>' % ui_escape(corp.get('name') or LU_CORP_UI_TITLE)
            if corp.get('ticker'):
                title += ui_dim('  [%s]' % ui_escape(corp.get('ticker')))
            label(self.head, title, EveLabelLarge, align=C.CENTERLEFT, left=14)
            members = corp.get('members') or []
            online = len([member for member in members if member.get('online') != 'offline'])
            facts = '%d members, %d online' % (len(members), online)
            if corp:
                facts += ' - %s' % ('you are CEO' if corp.get('isCEO') else 'read only (not CEO)')
            label(self.head, ui_dim(facts), align=C.CENTERRIGHT, left=14)

        def draw_nav(self):
            self.nav.Flush()
            for key, caption in LU_CORP_UI_PAGES:
                entry = Container(parent=self.nav, align=C.TOTOP, height=30,
                                  bgColor=UI_PICKED_RGBA if key == self.page else None, state=C.UI_PICKCHILDREN)
                button(entry, caption, self.go, (key,), align=C.TOALL)

        def page_overview(self, corp):
            members = corp.get('members') or []
            home = corp.get('home') or {}
            heading(self.main, 'Corporation', padTop=0)
            label(self.main, 'HQ: %s%s' % (ui_escape(home.get('stationName') or 'none'),
                                           '' if home.get('hasOffice') else ui_tone('warn', '  (no office)')))
            counts = ui_doing_counts(members)
            working = sum(count for key, count in counts.items() if key not in ('idle', 'shipless', 'podded', 'moving'))
            label(self.main, 'Working: %d of %d  %s' % (working, len(members), ui_dim(
                ', '.join('%s %d' % (key, counts[key]) for key in sorted(counts)))))
            heading(self.main, 'Needs attention')
            needs = ui_needs(corp)
            if not needs:
                label(self.main, ui_tone('good', 'Nothing blocks the corp right now.'))
            for tone, words in needs:
                label(self.main, ui_tone(tone, ui_escape(words)), padBottom=2)
            last = corp.get('lastCall')
            if last:
                heading(self.main, 'Last op call')
                label(self.main, '%s: %d answered' % (ui_escape(last.get('name')), int(last.get('attending') or 0)))
                self.draw_refused(last.get('refused'))

        def page_members(self, corp):
            members = corp.get('members') or []
            heading(self.main, 'Members (%d)' % len(members), padTop=0)
            if not members:
                label(self.main, ui_dim('No NPC members yet.'))
            for member in sorted(members, key=lambda entry: (entry.get('careerRole') or '', entry.get('name') or '')):
                line = row(self.main, 20)
                cell(line, '<b>%s</b>' % ui_escape(member.get('name')), 190)
                cell(line, ui_dim(ui_escape(member.get('careerTitle') or '')), 120)
                ship = member.get('ship')
                cell(line, ui_escape(ship.get('name')) if ship else ui_tone('warn', 'no ship'), 170)
                doing = member.get('doing') or {}
                cell(line, ui_tone(doing.get('tone'), ui_escape(doing.get('words') or '')), 200)
                online = member.get('online')
                if online:
                    cell(line, ui_tone('good' if online == 'online' else 'warn' if online == 'break' else None, online), 70)
                for warning in member.get('warnings') or []:
                    label(self.main, ui_tone('warn', '   ' + ui_escape(warning)))

        def page_operations(self, corp):
            ops_data = corp.get('ops')
            if ops_data is None:
                label(self.main, ui_dim('Operations are not running on this server.'))
                return
            is_ceo = corp.get('isCEO') is True
            heading(self.main, 'New op', padTop=0)
            form = row(self.main, 28)
            hook = Hook(lambda *args: setattr(self, 'new_type', args[-1]))
            combo = Combo(parent=form, align=C.TOLEFT, width=110, options=LU_CORP_UI_OP_TYPES, select=self.new_type,
                          callback=hook.Call, padRight=6)
            combo.lu_hook = hook
            name_hook = Hook(lambda *args: setattr(self, 'new_name', self.name_edit.GetValue() if self.name_edit else ''))
            self.name_edit = SingleLineEditText(parent=form, align=C.TOLEFT, width=200, setvalue=self.new_name,
                                                OnChange=name_hook.Call, padRight=6)
            self.name_edit.lu_hook = name_hook
            button(form, 'Draft', self.draft, enabled=is_ceo, primary=True)
            label(self.main, ui_dim('Mining waits docked at the HQ; fleet and roam stage in your current system. '
                                    'Set targets and slots in LU Command for now.'), padTop=2)
            ops = ops_data.get('ops') or []
            heading(self.main, 'Open ops (%d)' % len(ops))
            if not ops:
                label(self.main, ui_dim('No open ops.'))
            for op in ops:
                self.draw_op(op, is_ceo)
            reports = ops_data.get('reports') or []
            if reports:
                heading(self.main, 'Recent reports')
                for report in reports[:5]:
                    label(self.main, '%s %s' % (ui_escape(report.get('name')),
                                                ui_dim('- %d attended, %s' % (int(report.get('attended') or 0),
                                                                              ui_duration((report.get('durationMs') or 0) // 1000)))))

        # ---- Settings: the CEO edits (the server refuses anyone else), every mix is allowed and warned about ----
        def page_settings(self, corp):
            settings = corp.get('settings')
            if not settings:
                label(self.main, ui_dim('Settings need corp planning, which is not running on this server.'))
                return
            is_ceo = corp.get('isCEO') is True
            if not is_ceo:
                label(self.main, ui_dim('Only the CEO can change these.'), padBottom=4)
            heading(self.main, 'Hangar divisions', padTop=0)
            label(self.main, ui_dim('Any function can use any division 1-7, one division can serve all of them.'))
            divisions = settings.get('divisions') or {}
            for key, caption in UI_DIVISION_ROLES:
                line = row(self.main, 26)
                cell(line, ui_escape(caption), 330)
                label(line, '%s' % divisions.get(key), align=C.TOLEFT, width=36)
                low = 0 if key == 'trade' else 1
                button(line, '-', self.step_division, (key, -1, low), enabled=is_ceo)
                button(line, '+', self.step_division, (key, 1, low), enabled=is_ceo)
            self.draw_warnings(settings.get('divisionWarnings'))
            heading(self.main, 'Wallets: who pays from what')
            wallets = settings.get('wallets') or {}
            for key, caption in UI_WALLET_ROLES:
                line = row(self.main, 26)
                cell(line, ui_escape(caption), 330)
                label(line, ui_escape(ui_wallet_name(wallets.get(key))), align=C.TOLEFT, width=110)
                button(line, '-', self.step_wallet, (key, -1), enabled=is_ceo)
                button(line, '+', self.step_wallet, (key, 1), enabled=is_ceo)
            self.draw_warnings(settings.get('walletWarnings'))
            heading(self.main, 'Blueprint fund')
            line = row(self.main, 26)
            cell(line, 'ISK set aside for blueprints the plans miss', 330)
            label(line, ui_escape(ui_fund_name(settings.get('fundDivision'))), align=C.TOLEFT, width=190)
            button(line, '-', self.step_fund, (-1,), enabled=is_ceo)
            button(line, '+', self.step_fund, (1,), enabled=is_ceo)
            heading(self.main, 'Blocked job mail')
            line = row(self.main, 26)
            on = settings.get('blockedNotices') is True
            cell(line, 'Mail the CEO when corp jobs are blocked for want of ISK or a material', 430)
            button(line, 'On' if on else 'Off', self.toggle_notices, (not on,), enabled=is_ceo)

        def draw_warnings(self, codes):
            for code in codes or []:
                label(self.main, ui_tone('warn', ui_escape(ui_warning_words(code))), padTop=2)

        def step_division(self, role, delta, low):
            divisions = ((self.corp or {}).get('settings') or {}).get('divisions') or {}
            value = ui_division_step(divisions.get(role), delta, low, 7)
            self.act('SetDivisions', {'layout': {role: value}})

        def step_wallet(self, role, delta):
            wallets = ((self.corp or {}).get('settings') or {}).get('wallets') or {}
            value = ui_division_step(wallets.get(role) or 1000, delta, 1000, 1006)
            self.act('SetWallets', {'layout': {role: value}})

        def step_fund(self, delta):
            division = ((self.corp or {}).get('settings') or {}).get('fundDivision') or 2
            self.act('SetFundDivision', {'division': ui_division_step(division, delta, 1, 7)})

        def toggle_notices(self, on):
            self.act('SetBlockedNotices', {'on': bool(on)})

        def page_where(self, corp):
            places = ui_member_places(corp)
            is_ceo = corp.get('isCEO') is True
            members = set(member.get('characterID') for member in corp.get('members') or [])
            self.picked = set(pick for pick in self.picked if pick in members)
            heading(self.main, 'Send picked members', padTop=0)
            bar = row(self.main, 28)
            hook = Hook(lambda *args: setattr(self, 'quick_type', args[-1]))
            combo = Combo(parent=bar, align=C.TOLEFT, width=110, options=LU_CORP_UI_QUICK_TYPES, select=self.quick_type,
                          callback=hook.Call, padRight=6)
            combo.lu_hook = hook
            where = self.quick_system
            button(bar, 'Draft op for %d picked' % len(self.picked), self.quick_op, enabled=is_ceo and bool(self.picked),
                   primary=True)
            button(bar, 'Clear', self.clear_picks, enabled=bool(self.picked))
            label(self.main, ui_dim('Fleet and roam stage in %s; mining waits docked at the HQ. Slots are sized to the picked '
                                    'members, but the server still picks who answers: check "Would come now" on Operations, '
                                    'then Call.' % ui_escape(self.system_name(where) if where else 'the system you pick last')),
                  padTop=2)
            for system_id, group in places:
                heading(self.main, '%s (%d)' % (self.system_name(system_id), len(group)))
                head = row(self.main, 26)
                if system_id:
                    button(head, 'Show on map', self.show_on_map, (system_id,))
                button(head, 'Pick all here', self.pick_all, (system_id, [entry.get('characterID') for entry in group]),
                       enabled=is_ceo)
                for member in group:
                    line = row(self.main, 24)
                    picked = member.get('characterID') in self.picked
                    button(line, 'x' if picked else '+', self.toggle_pick, (member.get('characterID'), system_id), enabled=is_ceo)
                    cell(line, '<b>%s</b>' % ui_escape(member.get('name')), 190)
                    cell(line, ui_dim(ui_escape(member.get('careerTitle') or '')), 120)
                    doing = member.get('doing') or {}
                    cell(line, ui_tone(doing.get('tone'), ui_escape(doing.get('words') or '')), 220)

        def system_name(self, system_id):
            try:
                return cfg.evelocations.Get(system_id).name
            except Exception:
                return 'Unknown system' if not system_id else str(system_id)

        def show_on_map(self, system_id):
            try:
                from eve.client.script.ui.shared.mapView import mapViewUtil
                mapViewUtil.OpenMap(interestID=system_id)
            except Exception as error:
                say(ui_colored(UI_WARN, 'The star map could not open: %s' % ui_escape(error)))

        def toggle_pick(self, character_id, system_id):
            if character_id in self.picked:
                self.picked.discard(character_id)
            elif len(self.picked) < LU_CORP_UI_MAX_PICKED:
                self.picked.add(character_id)
                self.quick_system = system_id
            self.render()

        def pick_all(self, system_id, character_ids):
            for character_id in character_ids:
                if len(self.picked) >= LU_CORP_UI_MAX_PICKED:
                    break
                self.picked.add(character_id)
            self.quick_system = system_id
            self.render()

        def clear_picks(self):
            self.picked = set()
            self.render()

        def quick_op(self):
            payload = {'type': self.quick_type, 'characterIDs': sorted(self.picked)}
            if self.quick_system:
                payload['stagingSystemID'] = self.quick_system
            self.picked = set()
            self.page = 'operations'
            self.act('QuickOp', payload)

        def draft(self):
            payload = {'type': self.new_type}
            if self.new_name:
                payload['name'] = self.new_name
            self.new_name = ''
            try:
                if self.name_edit is not None and not self.name_edit.destroyed:
                    self.name_edit.SetValue('')
            except Exception:
                pass
            self.act('CreateOp', payload)

        def draw_op(self, op, is_ceo):
            label(self.main, '<b>%s</b>  %s' % (ui_escape(op.get('name')), ui_dim(ui_escape(ui_op_line(op)))),
                  EveLabelMedium, padTop=8)
            target = op.get('target') or {}
            if target.get('name'):
                label(self.main, ui_dim('Target: %s' % ui_escape(target.get('name'))))
            preview = op.get('preview')
            status = op.get('status')
            if preview is not None:
                attending = preview.get('attending') or []
                names = ', '.join(ui_escape(entry.get('name')) for entry in attending[:8])
                label(self.main, ui_tone('good' if attending else 'bad', 'Would come now: %d' % len(attending)) +
                      (ui_dim('  (%s)' % names) if names else ''))
                strength = preview.get('strength')
                if strength:
                    label(self.main, ui_tone('good' if strength.get('enough') else 'bad',
                                             'Squad strength %.2f of the site (the call needs over 0.6)' % float(strength.get('ratio') or 0)))
                self.draw_refused(preview.get('refused'))
            else:
                attendees = op.get('attendees') or []
                label(self.main, '%d on the op' % len(attendees) + (
                    ui_dim(', running %s' % ui_duration(op.get('runningSeconds'))) if op.get('runningSeconds') else ''))
            actions = row(self.main, 26, padTop=4)
            op_id = op.get('opID')
            if status in LU_CORP_UI_CALLABLE:
                button(actions, 'Call', self.act, ('CallOp', {'opID': op_id}), enabled=is_ceo, primary=True)
            if status in LU_CORP_UI_RECALLABLE:
                button(actions, 'Recall', self.act, ('RecallOp', {'opID': op_id}), enabled=is_ceo)
            button(actions, 'Close', self.act, ('CloseOp', {'opID': op_id}), enabled=is_ceo)

        def draw_refused(self, refused):
            groups = ui_reason_groups(refused)
            if not groups:
                return
            label(self.main, ui_dim('Could not come:'), padTop=2)
            for reason, count, names in groups[:8]:
                shown = ', '.join(ui_escape(name) for name in names[:5])
                label(self.main, '   %s %s' % (ui_tone('warn', '%d %s' % (count, ui_escape(reason))),
                                              ui_dim('(%s)' % shown) if shown else ''))

    owner = Controller()

    def install_neocom_button():
        try:
            from eve.client.script.ui.shared.neocom.neocom import neocomConst
            from eve.client.script.ui.shared.neocom.neocom.btnData.btnDataNode import BtnDataNode
            from eve.client.script.ui.shared.neocom.neocom.buttons.buttonWindow import ButtonWindow
            from eve.client.script.ui.shared.neocom.neocom.fixedButtonExtension import FixedButtonExtension
            from eve.client.script.ui.shared.neocom.neocom.neocomButtonClasses import NEOCOM_BUTTON_CLASSES_BY_ID

            class LuCorpUiNeocomButton(ButtonWindow):
                def OnClickCommand(self):
                    if owner.usable():
                        uthread.new(owner.open)

            class LuCorpUiNeocomExtension(FixedButtonExtension):
                @property
                def is_visible(self):
                    return True

                def create_button_data(self, parent):
                    return BtnDataNode(
                        parent=parent, btnID=LU_CORP_UI_NEOCOM_ID, btnType=neocomConst.BTNTYPE_EVENT,
                        label=LU_CORP_UI_BUTTON_LABEL, iconPath=LU_CORP_UI_ICON,
                        wndCls=LuCorpUiWindow, isRemovable=False, isDraggable=False)

            return NeocomButton(sm.GetService('neocom'), LuCorpUiNeocomExtension(),
                                NEOCOM_BUTTON_CLASSES_BY_ID, LuCorpUiNeocomButton)
        except Exception as error:
            say(ui_colored(UI_WARN, 'LU Corp v2 has no Neocom button: %s' % ui_escape(error)))
            return None

    try:
        for event in owner.__notifyevents__:
            sm.RegisterForNotifyEvent(owner, event)
            owner.registered.append(event)
    except Exception:
        owner.dispose()
        raise
    owner.neocom = install_neocom_button()
    return owner
