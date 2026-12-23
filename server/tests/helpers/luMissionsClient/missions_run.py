# TEST ONLY: runs the LU missions client module (_secondary/luMissionsClient/client/missions.py)
# under Python 3 against fake client modules shaped like the stock ones it patches
# (evemissions.client.data/mission, jobboard agent_missions job/provider,
# missions.client.active_agent_mission; decompiled shapes in docs/CLIENT-CODE.md). The real
# client is Python 2.7; this checks the logic. Exits non-zero with the failed check.
import builtins, json, sys, types

LU_ID = 910100001
STOCK_ID = 123
calls = []


def module(name, **attrs):
    mod = types.ModuleType(name)
    mod.__dict__.update(attrs)
    sys.modules[name] = mod
    return mod


class StockRow(object):
    nameID = 555
    contentTags = [7]
    messages = {'messages.mission.briefing': 556}
    contentTemplate = 'agent.missionTemplatizedContent_BasicTradeMission'
    nodeGraphID = 9
    clientObjectives = None
    extraStandings = None


def get_mission(mission_id):
    return StockRow() if mission_id == STOCK_ID else None


data = module('evemissions.client.data', get_mission=get_mission,
              get_mission_name_id=lambda mission_id: data.get_mission(mission_id).nameID)
module('localization', GetByMessageID=lambda message_id: u'msg:%s' % message_id)
module('agentinteraction.textutils', fix_text=lambda text: u'fixed:' + text)

# evemissions/client/mission.py: Mission keeps the row it looked up at creation.
mission_mod = module('evemissions.client.mission', get_mission=get_mission)
exec('''
class Mission(object):
    def __init__(self, mission_id, agent_id, state=None, expiration_time=None, is_important=False):
        self.mission_id = mission_id
        self.agent_id = agent_id
        self._mission = get_mission(mission_id)
    @property
    def name(self):
        return getattr(self._mission, 'nameID', None)
    @property
    def content_tag_ids(self):
        return self._mission.contentTags or []
    def get_message_id(self, message_id):
        return self._mission.messages.get(message_id, None)
    def get_standings(self):
        return self._mission.extraStandings
''', mission_mod.__dict__)

# jobboard/client/features/agent_missions/job.py
job_mod = module('jobboard.client.features.agent_missions.job', get_mission=get_mission)
exec('''
import localization
class AgentMissionJob(object):
    def __init__(self, job_id, provider, agent_mission):
        self._agent_mission = agent_mission
        self._data = None
        self.content_id = agent_mission.mission_id
        self.agent_id = agent_mission.agent_id
    @property
    def data(self):
        if not self._data:
            self._data = get_mission(self.content_id)
        return self._data
    @property
    def content_template_id(self):
        return self.data.contentTemplate
    @property
    def title(self):
        return localization.GetByMessageID(self.data.nameID)
    @property
    def description(self):
        message_id = self._agent_mission.get_message_id('messages.mission.briefing')
        return localization.GetByMessageID(message_id) if message_id else ''
    def tags(self):
        return [1] + list(self._agent_mission.content_tag_ids)

class FleetMembersAgentMissionJob(AgentMissionJob):
    pass
''', job_mod.__dict__)

provider_mod = module('jobboard.client.features.agent_missions.provider')
provider_mod.Mission = mission_mod.Mission
provider_mod.AgentMissionJob = job_mod.AgentMissionJob
exec('''
class AgentMissionsJobProvider(object):
    def _construct_job(self, job_id, journal_entry):
        mission_state, is_important, mission_type, mission_name, agent_id, expiration_time, bookmarks, remote_offerable, remote_completable, content_id = journal_entry
        return AgentMissionJob(job_id, self, Mission(mission_id=content_id, agent_id=agent_id, state=mission_state))
''', provider_mod.__dict__)

active_mod = module('missions.client.active_agent_mission', get_mission=get_mission)
exec('''
from localization import GetByMessageID
class ActiveAgentMission(object):
    def __init__(self, mission_info):
        self.agent_id = mission_info[4]
        self.content_id = mission_info[9]
    @property
    def fsd_data(self):
        return get_mission(self.content_id)
    @property
    def mission_name(self):
        return GetByMessageID(self.fsd_data.nameID)
    @property
    def node_graph_id(self):
        return self.fsd_data.nodeGraphID
    def start(self):
        if not self.node_graph_id and not self.fsd_data.clientObjectives:
            return 'no graph'
        return 'graph'
''', active_mod.__dict__)


class Agents(object):
    def GetMissionBriefingInfo(self, agent_id):
        calls.append(('briefing', agent_id))
        return {'Mission Title ID': u'Server title', 'Mission Briefing ID': u'Bring the goods.'}


class Sm(object):
    def GetService(self, name):
        assert name == 'agents', name
        return Agents()


def journal(content_id, title, agent_id=3008416):
    return (2, 0, u'Distribution', title, agent_id, None, [], 0, 0, content_id)


def check(label, condition):
    if not condition:
        print('FAILED: ' + label)
        sys.exit(1)


def raises(fn):
    try:
        fn()
    except AttributeError:
        return True
    return False


provider = provider_mod.AgentMissionsJobProvider()
early_mission = mission_mod.Mission(LU_ID, 3008416)
originals = {
    'data': data.get_mission,
    'title': job_mod.AgentMissionJob.__dict__['title'],
    'description': job_mod.AgentMissionJob.__dict__['description'],
    'construct': provider_mod.AgentMissionsJobProvider.__dict__['_construct_job'],
    'content_tag_ids': mission_mod.Mission.__dict__['content_tag_ids'],
    'init': active_mod.ActiveAgentMission.__dict__['__init__'],
    'name': active_mod.ActiveAgentMission.__dict__['mission_name'],
}

# Stock behaviour first: the errors the real client logged (C11).
stock_job = provider._construct_job(1, journal(LU_ID, u'Station Supply Shortage'))
check('stock: LU job tags raise', raises(stock_job.tags))
check('stock: LU job title raises', raises(lambda: stock_job.title))
check('stock: LU node graph raises', raises(lambda: active_mod.ActiveAgentMission(journal(LU_ID, u'x')).node_graph_id))

source = open(sys.argv[1]).read()
namespace = {'__builtins__': builtins, '__name__': 'lu_client_luMissionsClient'}
exec(compile(source, '<lu-luMissionsClient>', 'exec'), namespace)
controller = namespace['install'](Sm(), types.SimpleNamespace(charid=90000001), lambda: True)
check('all four patches applied: %s %s' % (controller.applied, controller.failed),
      controller.applied == ['data', 'mission', 'jobBoard', 'activeMission'] and controller.failed == [])

job = provider._construct_job(2, journal(LU_ID, u'Station Supply Shortage'))
check('LU job: tags are the feature tag only', job.tags() == [1])
check('LU job: title is the journal row text', job.title == u'Station Supply Shortage')
check('LU job: content template is none', job.content_template_id is None)
check('LU job: description is the server briefing', job.description == u'fixed:Bring the goods.')
check('LU job: description asked once', job.description and calls.count(('briefing', 3008416)) == 1)
calls[:] = []
check('LU job made before install: title from the server', stock_job.title == u'Server title')
check('LU job made before install: title asked once', stock_job.title == u'Server title' and len(calls) == 1)
check('LU job made before install: tags', stock_job.tags() == [1])
check('Mission made before install: tags, messages, standings',
      early_mission.content_tag_ids == [] and early_mission.get_message_id('x') is None and early_mission.get_standings() is None)
fleet = job_mod.FleetMembersAgentMissionJob(3, provider, mission_mod.Mission(LU_ID, 3008417))
calls[:] = []
check('fleet member LU job: generic title, no briefing call',
      fleet.title == u'Living Universe mission' and fleet.description == '' and calls == [])
active = active_mod.ActiveAgentMission(journal(LU_ID, u'Station Supply Shortage'))
check('active LU mission: no node graph, no objectives started', active.node_graph_id is None and active.start() == 'no graph')
check('active LU mission: name is the journal text', active.mission_name == u'Station Supply Shortage')
untitled = active_mod.ActiveAgentMission(journal(LU_ID, None))
calls[:] = []
check('active LU mission without a journal title: server title, asked once',
      untitled.mission_name == u'Server title' and untitled.mission_name == u'Server title' and len(calls) == 1)
# MW-16: an empty briefing answer is not kept and not asked again on every redraw; later it is asked again.
clock = [1000.0]
namespace['time'] = types.SimpleNamespace(time=lambda: clock[0])
answer = Agents.GetMissionBriefingInfo
Agents.GetMissionBriefingInfo = lambda self, agent_id: calls.append(('briefing', agent_id))
late_job = provider._construct_job(5, journal(LU_ID, None))
calls[:] = []
check('empty briefing: fallback title, empty description',
      late_job.title == u'Living Universe mission' and late_job.description == '' and len(calls) == 2)
calls[:] = []
check('empty briefing: a redraw right after makes no call',
      late_job.title == u'Living Universe mission' and late_job.description == '' and calls == [])
Agents.GetMissionBriefingInfo = answer
clock[0] += 10
check('empty briefing not cached: title and description arrive on a later draw',
      late_job.title == u'Server title' and late_job.description == u'fixed:Bring the goods.')
# The mission tracker: the same for its name (another agent, so nothing is remembered for it).
Agents.GetMissionBriefingInfo = lambda self, agent_id: calls.append(('briefing', agent_id))
late_active = active_mod.ActiveAgentMission(journal(LU_ID, None, 3008418))
calls[:] = []
check('active mission, empty briefing: fallback name, asked once over two reads',
      late_active.mission_name == u'Living Universe mission' and
      late_active.mission_name == u'Living Universe mission' and len(calls) == 1)
Agents.GetMissionBriefingInfo = answer
clock[0] += 10
check('active mission, empty briefing not stored: the name arrives on a later read',
      late_active.mission_name == u'Server title')
check('data lookups of an LU ID answer', data.get_mission_name_id(LU_ID) is None)
check('an LU ID the client knows nothing about outside the range stays None', data.get_mission(911000000) is None)

stock = provider._construct_job(4, journal(STOCK_ID, 555))
check('stock job untouched', stock.title == u'msg:555' and stock.tags() == [1, 7] and stock.description == u'msg:556')
check('stock active mission untouched', active_mod.ActiveAgentMission(journal(STOCK_ID, 555)).mission_name == u'msg:555')

# A module imported while the patch is on takes the patched lookup; dispose restores it too.
late = module('late.importer', get_mission=data.get_mission)
controller.dispose()
check('dispose: data restored', data.get_mission is originals['data'])
for mod in (mission_mod, job_mod, active_mod, late):
    check('dispose: %s restored' % mod.__name__, mod.get_mission is originals['data'])
check('dispose: classes restored',
      job_mod.AgentMissionJob.__dict__['title'] is originals['title'] and
      job_mod.AgentMissionJob.__dict__['description'] is originals['description'] and
      provider_mod.AgentMissionsJobProvider.__dict__['_construct_job'] is originals['construct'] and
      mission_mod.Mission.__dict__['content_tag_ids'] is originals['content_tag_ids'] and
      active_mod.ActiveAgentMission.__dict__['__init__'] is originals['init'] and
      active_mod.ActiveAgentMission.__dict__['mission_name'] is originals['name'])
check('dispose: stock behaviour back', raises(provider._construct_job(5, journal(LU_ID, u'x')).tags))

# Installed again (a later character): works the same and leaves nothing behind.
again = namespace['install'](Sm(), types.SimpleNamespace(charid=90000002), lambda: True)
check('reinstall: title', provider._construct_job(6, journal(LU_ID, u'Again')).title == u'Again')
again.dispose()
check('reinstall: restored', data.get_mission is originals['data'] and mission_mod.get_mission is originals['data'])
print(json.dumps({'ok': True}))
