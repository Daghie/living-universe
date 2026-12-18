"use strict";

// Content shells: LU missions registered once with missionAuthority so the client gets a real
// content ID with its title and agent lines (plain text; the client does not localise them).
// A generated offer clones a shell and fills in what the live world decided: the item, the
// quantity and the reward. The stock record keeps those (cargo, rewards) from the offer on.

const ISK_TYPE_ID = 29;
// The LU range missionAuthority accepts is 910,000,000-910,999,999; the sample uses 910000001-3.
const SHELL_IDS = Object.freeze({ SHORTAGE_DELIVERY: 910100001, FREIGHT_COURIER: 910100002 });

// b28 (owner play-test, 18 Nov): every LU mission title starts with "LU - " wherever the player sees it
// (journal, Opportunities, offer and briefing all show this plain string). Never added twice.
const LU_TITLE_PREFIX = "LU - ";
function luTitle(title) {
  const value = String(title);
  return value.startsWith(LU_TITLE_PREFIX) ? value : `${LU_TITLE_PREFIX}${value}`;
}

// b33 "freelance jobs v1" (plan cut 1): the shortage-delivery, station-supply, courier and freight
// missions are what a freelance job board would offer, so their titles say so. Title only: no new mechanics.
const FREELANCE_LABEL = "Freelance job: ";
function freelanceTitle(title) {
  const value = String(title);
  return value.startsWith(FREELANCE_LABEL) ? value : `${FREELANCE_LABEL}${value}`;
}

function text(value) {
  return { messageID: null, text: String(value), metadata: null, tokens: null };
}

// A "bring N of X to my station" mission: stock fetch mode (missionKind "trade"), the drop-off is
// the agent's own station and nothing is handed out at accept.
function buildTradeShell({ missionID, title, lines, expirationMinutes = 1440 }) {
  return {
    missionID,
    contentTemplate: "agent.missionTemplatizedContent_BasicTradeMission",
    nameID: null,
    contentTags: [],
    messages: {},
    localizedName: text(luTitle(title)),
    localizedMessages: Object.fromEntries(Object.entries(lines).map(([key, value]) => [key, text(value)])),
    hasStandingRewards: false,
    fixedLpRewardAlpha: 0,
    fixedLpRewardOmega: 0,
    expirationTime: expirationMinutes,
    agentTypeID: null,
    corporationID: null,
    factionID: null,
    initialAgentGiftTypeID: null,
    initialAgentGiftQuantity: null,
    nodeGraphID: null,
    missionTemplateID: "",
    killMission: null,
    courierMission: { objectiveSingleton: 0, objectiveTypeID: 34, objectiveQuantity: 1 },
    missionRewards: null,
    clientObjectives: null,
    extraStandings: null,
    remoteCompletable: null,
    missionKind: "trade",
    missionFlavor: "basic",
    isEpicArc: false,
    isHeraldry: false,
    isResearch: false,
    isStoryline: false,
    isGenericStoryline: false,
    isAgentInteraction: false,
    isTalkToAgent: false,
  };
}

// The bonus an LU offer carries: the amount rounded, at least 1 ISK.
function authoredBonus(bonusIsk) {
  const value = Math.round(Number(bonusIsk) || 0);
  return value >= 1 ? value : 1;
}

// The per-offer mission object handed to the stock offer seam.
function fillTradeShell(shell, { typeID, quantity, iskReward, bonusIsk = 0 }) {
  const mission = JSON.parse(JSON.stringify(shell));
  mission.courierMission = { objectiveSingleton: 0, objectiveTypeID: typeID, objectiveQuantity: quantity };
  mission.missionRewards = {
    reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: Math.round(iskReward) },
    // Mission builder v1, design 12 C: always author a bonus, never below 1 ISK. A 0 (or missing) authored
    // bonus makes the stock path pay the table bonus instead, so "0 %" means 1 ISK.
    bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: authoredBonus(bonusIsk) },
  };
  return mission;
}

const SHORTAGE_DELIVERY_SHELL = Object.freeze(buildTradeShell({
  missionID: SHELL_IDS.SHORTAGE_DELIVERY,
  title: freelanceTitle("Station Supply Shortage"),
  lines: {
    "messages.mission.offered.agentsays":
      "Our station is short of the goods listed in your objectives, and our own haulers cannot fill the gap " +
      "soon enough. Bring the full amount to my station and you will be paid from our own treasury, at a fair " +
      "price and a little over.<br><br>Buy it, mine it or haul it in; I only care that it arrives.",
    "messages.mission.briefing":
      "Our station is short of the goods listed in your objectives. Deliver the full amount to this station's " +
      "item hangar, or bring it in your ship's hold and report in while docked here. Payment comes from our " +
      "own treasury.",
    "messages.mission.accepted.agentsays":
      "Good. The amount is in your objectives. Bring it to this station and report back to me.",
    "messages.root.missioninprogress.agentsays":
      "We are still waiting for the delivery. Bring the full amount to this station.",
    "messages.mission.completed.agentsays":
      "That fills the gap. The payment is in your wallet. Thank you.",
    "messages.mission.declined.agentsays":
      "Then I will look for another supplier.",
    "messages.mission.quitted.agentsays":
      "A pity. I will have to find the goods elsewhere.",
  },
}));

// b27 P4: a stock courier mission (missionKind "courier", transport mode). The cargo appears in the
// agent station's item hangar at accept; the drop-off is named per offer (luCourierDropoffStationID,
// read by the LU missions seam in buildMissionRecord). Rewards stay the stock courier table.
function buildCourierShell({ missionID, title, lines, expirationMinutes = 1440 }) {
  return {
    ...buildTradeShell({ missionID, title, lines, expirationMinutes }),
    contentTemplate: "agent.missionTemplatizedContent_BasicCourierMission",
    missionKind: "courier",
  };
}

function fillCourierShell(shell, { typeID, quantity, dropoffStationID }) {
  const mission = JSON.parse(JSON.stringify(shell));
  mission.courierMission = { objectiveSingleton: 0, objectiveTypeID: typeID, objectiveQuantity: quantity };
  mission.missionRewards = null;
  mission.luCourierDropoffStationID = dropoffStationID;
  return mission;
}

const FREIGHT_COURIER_SHELL = Object.freeze(buildCourierShell({
  missionID: SHELL_IDS.FREIGHT_COURIER,
  title: freelanceTitle("Faction Freight Run"),
  lines: {
    "messages.mission.offered.agentsays":
      "Our haulers are moving goods from this station to the one named in your objectives, and this " +
      "consignment did not fit on the last run. Take it there for us.<br><br>The cargo will be waiting in your " +
      "item hangar once you accept. Deliver all of it to the destination station and report in.",
    "messages.mission.briefing":
      "Carry the consignment in your objectives from this station to the destination station, on one of our " +
      "own freight routes. It is placed in your item hangar when you accept.",
    "messages.mission.accepted.agentsays":
      "The consignment is in your item hangar. The destination is in your Agent Missions folder.",
    "messages.root.missioninprogress.agentsays":
      "The consignment has not arrived yet. Deliver all of it to the destination station.",
    "messages.mission.completed.agentsays":
      "Delivered. That keeps our route moving. Thank you.",
    "messages.mission.declined.agentsays":
      "Then it waits for the next hauler.",
    "messages.mission.quitted.agentsays":
      "Then bring the consignment back, please.",
  },
}));

module.exports = { authoredBonus, ISK_TYPE_ID, SHELL_IDS, LU_TITLE_PREFIX, luTitle, FREELANCE_LABEL, freelanceTitle, SHORTAGE_DELIVERY_SHELL, FREIGHT_COURIER_SHELL, buildTradeShell, fillTradeShell,
  buildCourierShell, fillCourierShell };
