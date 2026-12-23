# LU missions in the client's mission lists. Python 2.7: it runs inside the EVE client.
# docs/CLIENT-UI-DELIVERY.md
#
# The client's static mission data (evemissions.client.data.get_mission) has no row for an LU
# content ID (910000000-910999999: the supply missions, the sample agents' missions, freight
# couriers), so its readers get None and raise: the Opportunities board's content tags, the
# active mission's node graph. install() answers those IDs with a stand-in row (no tags, no
# graph, no message IDs) and shows the server's own title and briefing text in the job board
# and the mission tracker. Stock IDs, and any ID the client does know, are left alone.
# dispose() puts every patched name back. No client file changes.

import numbers
import sys
import time
import types

LU_CONTENT_ID_MIN = 910000000
LU_CONTENT_ID_MAX = 910999999
FALLBACK_TITLE = u'Living Universe mission'
BRIEFING_KEY = 'Mission Briefing ID'
TITLE_KEY = 'Mission Title ID'
EMPTY_RETRY_SECONDS = 10
_MISSING = object()

try:
    _TEXT_TYPES = (basestring,)
except NameError:
    _TEXT_TYPES = (str,)


def is_lu_content_id(content_id):
    try:
        return LU_CONTENT_ID_MIN <= int(content_id) <= LU_CONTENT_ID_MAX
    except (TypeError, ValueError):
        return False


class LuMissionData(object):
    """Stands in for the client's static row of an LU mission: nothing the client must look up."""

    def __init__(self, content_id):
        self.missionID = content_id
        self.nameID = None
        self.contentTags = []
        self.messages = {}
        self.contentTemplate = None
        self.nodeGraphID = None
        self.clientObjectives = None
        self.extraStandings = None

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return None


def _import(name):
    loaded = sys.modules.get(name)
    if loaded is None:
        __import__(name)
        loaded = sys.modules[name]
    return loaded


def _value(info, key):
    if info is None:
        return None
    try:
        return info[key]
    except Exception:
        return getattr(info, key, None)


def _text(value):
    if isinstance(value, _TEXT_TYPES) and value:
        return value
    if isinstance(value, numbers.Integral) and not isinstance(value, bool) and value > 0:
        try:
            return _import('localization').GetByMessageID(value)
        except Exception:
            return None
    return None


def _fix(text):
    try:
        return _import('agentinteraction.textutils').fix_text(text)
    except Exception:
        return text


# Loaded modules whose global get_mission is this function. Reads each module's __dict__, so a
# lazy module's __getattr__ never runs.
def _modules_holding(function):
    found = []
    for module in list(sys.modules.values()):
        names = getattr(module, '__dict__', None) if module is not None else None
        if isinstance(names, dict) and names.get('get_mission') is function:
            found.append(module)
    return found


class _Patches(object):
    def __init__(self):
        self.undo = []

    # A class keeps its own entry (an inherited one is deleted again on restore); a module its global.
    def set(self, owner, name, value):
        if isinstance(owner, types.ModuleType):
            old = getattr(owner, name, _MISSING)
        else:
            old = owner.__dict__.get(name, _MISSING)
        self.undo.append((owner, name, old))
        setattr(owner, name, value)

    def restore(self):
        for owner, name, old in reversed(self.undo):
            try:
                if old is _MISSING:
                    delattr(owner, name)
                else:
                    setattr(owner, name, old)
            except Exception:
                pass
        self.undo = []


class LuMissionsClient(object):

    def __init__(self, sm_, session_):
        self.sm = sm_
        self.session = session_
        self.patches = _Patches()
        self.rows = {}
        self.applied = []
        self.failed = []
        self.original_get_mission = None
        self.get_mission = None
        self.empty = {}

    # The agent window's own briefing call: the server answers an LU mission with its text.
    def briefing_info(self, agent_id):
        try:
            return self.sm.GetService('agents').GetMissionBriefingInfo(agent_id)
        except Exception:
            return None

    # One briefing text, or None. An empty answer is remembered for a few seconds, so redraws do not ask again.
    def briefing_text(self, agent_id, key):
        asked = self.empty.get((agent_id, key))
        now = time.time()
        if asked is not None and 0 <= now - asked < EMPTY_RETRY_SECONDS:
            return None
        text = _text(_value(self.briefing_info(agent_id), key))
        if text:
            self.empty.pop((agent_id, key), None)
        else:
            self.empty[(agent_id, key)] = now
        return text

    def row(self, content_id):
        row = self.rows.get(content_id)
        if row is None:
            row = self.rows[content_id] = LuMissionData(content_id)
        return row

    def apply(self, label, patch):
        try:
            patch()
            self.applied.append(label)
        except Exception as error:
            self.failed.append(label)
            print('LU_CLIENT:luMissionsClient:PATCH_FAILED:%s:%s' % (label, error))

    # The static-data lookup, in evemissions.client.data and in every loaded module that
    # imported it by name. A module imported later takes the patched one from data.
    def patch_data(self):
        data = _import('evemissions.client.data')
        original = getattr(data.get_mission, '_lu_original', data.get_mission)
        owner = self

        def get_mission(mission_id, *args, **kwargs):
            row = original(mission_id, *args, **kwargs)
            if row is None and is_lu_content_id(mission_id):
                return owner.row(mission_id)
            return row
        get_mission._lu_original = original
        self.original_get_mission = original
        self.get_mission = get_mission
        self.patches.set(data, 'get_mission', get_mission)
        for module in _modules_holding(original):
            if module is not data:
                self.patches.set(module, 'get_mission', get_mission)

    # A Mission made before install keeps the None it looked up; it gets the stand-in instead.
    def patch_mission(self):
        cls = _import('evemissions.client.mission').Mission
        owner = self

        def fill(mission):
            if mission.__dict__.get('_mission') is None and is_lu_content_id(getattr(mission, 'mission_id', None)):
                mission._mission = owner.row(mission.mission_id)

        def wrap_property(name):
            original = cls.__dict__[name]

            def getter(mission):
                fill(mission)
                return original.fget(mission)
            self.patches.set(cls, name, property(getter))

        def wrap_method(name):
            original = cls.__dict__[name]

            def method(mission, *args, **kwargs):
                fill(mission)
                return original(mission, *args, **kwargs)
            self.patches.set(cls, name, method)

        wrap_property('content_tag_ids')
        wrap_method('get_message_id')
        wrap_method('get_standings')

    # The Opportunities board: the journal row's title (the server's text), and the briefing
    # the server gives the agent window.
    def patch_job_board(self):
        job_module = _import('jobboard.client.features.agent_missions.job')
        provider_cls = _import('jobboard.client.features.agent_missions.provider').AgentMissionsJobProvider
        job_cls = job_module.AgentMissionJob
        fleet_cls = getattr(job_module, 'FleetMembersAgentMissionJob', None)
        original_construct = provider_cls.__dict__['_construct_job']
        original_title = job_cls.__dict__['title']
        original_description = job_cls.__dict__['description']
        owner = self

        def _construct_job(provider, job_id, journal_entry):
            job = original_construct(provider, job_id, journal_entry)
            try:
                job._lu_title = journal_entry[3]
            except Exception:
                pass
            return job

        def own(job):
            return fleet_cls is None or not isinstance(job, fleet_cls)

        def title(job):
            if not is_lu_content_id(job.content_id):
                return original_title.fget(job)
            text = _text(job.__dict__.get('_lu_title'))
            if text is None:
                # A real answer is kept, so a redraw makes no call; an empty one is not, so it is asked again later.
                if not own(job):
                    return FALLBACK_TITLE
                text = owner.briefing_text(job.agent_id, TITLE_KEY)
                if not text:
                    return FALLBACK_TITLE
                job._lu_title = text
            return text

        def description(job):
            if not is_lu_content_id(job.content_id):
                return original_description.fget(job)
            if not own(job):
                return ''
            text = job.__dict__.get('_lu_description')
            if text is None:
                text = owner.briefing_text(job.agent_id, BRIEFING_KEY)
                if not text:
                    return ''
                text = job._lu_description = _fix(text)
            return text

        self.patches.set(provider_cls, '_construct_job', _construct_job)
        self.patches.set(job_cls, 'title', property(title))
        self.patches.set(job_cls, 'description', property(description))

    # The mission tracker: its name from the journal row it is made from.
    def patch_active_mission(self):
        cls = _import('missions.client.active_agent_mission').ActiveAgentMission
        original_init = cls.__dict__['__init__']
        original_name = cls.__dict__['mission_name']
        owner = self

        def __init__(mission, mission_info, *args, **kwargs):
            try:
                mission._lu_title = mission_info[3]
            except Exception:
                pass
            return original_init(mission, mission_info, *args, **kwargs)

        def mission_name(mission):
            if not is_lu_content_id(getattr(mission, 'content_id', None)):
                return original_name.fget(mission)
            text = _text(mission.__dict__.get('_lu_title'))
            if text is None:
                text = owner.briefing_text(mission.agent_id, TITLE_KEY)
                if not text:
                    return FALLBACK_TITLE
                mission._lu_title = text
            return text

        self.patches.set(cls, '__init__', __init__)
        self.patches.set(cls, 'mission_name', property(mission_name))

    def install(self):
        self.apply('data', self.patch_data)
        self.apply('mission', self.patch_mission)
        self.apply('jobBoard', self.patch_job_board)
        self.apply('activeMission', self.patch_active_mission)
        return self

    def dispose(self):
        self.patches.restore()
        # A module first imported while the patch was on holds the patched lookup too.
        if self.get_mission is not None:
            for module in _modules_holding(self.get_mission):
                try:
                    module.get_mission = self.original_get_mission
                except Exception:
                    pass
        self.get_mission = None
        self.rows = {}
        self.empty = {}


def install(sm_, session_, usable):
    return LuMissionsClient(sm_, session_).install()
