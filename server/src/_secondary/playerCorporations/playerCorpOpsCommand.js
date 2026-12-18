"use strict";

// /corpmember op: a dev command over the corp's operations, for checking ops
// without LU Command's Operations tab. Every action is the same call the tab
// makes, so the two cannot drift.

const OPS_HELP = [
  "/corpmember op: list open ops and the last reports",
  "/corpmember op create [here|<systemID>] [beltID] [name...]: draft a mining op staged at a belt",
  "/corpmember op create fleet [here|<systemID>] [site <siteID>|rats|hostile|hold] [name...]: a fleet op (default: the first combat site, else hold)",
  "/corpmember op create roam [<n>|<systemID>,<systemID>,...] [name...]: a roam of n systems from here (default 3), or through those systems",
  "/corpmember op roe <op> npcs|avoid|below <frigate|destroyer|cruiser|battlecruiser|battleship>",
  "/corpmember op share <op> <percent>: the attendees' share of bounties and loot",
  "/corpmember op limit <op> <minutes>: how long a hold op runs before it is recalled (10-480; otherwise the playerCorpHoldLimitMinutes setting, default 60, 0 = none)",
  "/corpmember op escape <op> on|off: whether the op's hulls warp out when about to die (default on; the LU Corp window sets it too)",
  "/corpmember op slots <op> miner=<n> hauler=<n> escort=<n> (combat: dps= logi= tackle= scout=)",
  "/corpmember op range <op> <jumps>",
  "/corpmember op who <op>: who would attend, and why the rest would not",
  "/corpmember op schedule <op> <minutes>|off",
  "/corpmember op call <op> | reinforce <op> | recall <op> | close <op>",
  "/corpmember op role <op> <characterID> <miner|hauler|dps|logi|tackle|scout>",
  "/corpmember op squad <op> <miner|hauler|escort> <mine|haul|escort|standby> [rock <entityID>|belt <beltID>]",
  "/corpmember op squad <op> <dps|logi|tackle|scout> <engage|standby>",
  "/corpmember op report [n]",
  "/corpmember op hulls <op>: a combat op's hulls on grid, their orders and the fleet's calls",
  "/corpmember op ship <op> <order> <all|squad:<id>|chars> [entityID|char:<id>] [rangeKm] [queue]: order hulls " +
    "(move needs no target: use the dev grid; approach orbit keep_range align warp hold stop attack tackle assist guard repair retreat resume)",
  "/corpmember op fleet <op> primary|secondary <entityID> | clear | formation <doctrine|line|brawl>",
  "/corpmember op home <op> <all|squad:<id>|chars> | join <op> <squadID> <chars> | move <op> [systemID]",
].join("\n");

const OP_ERRORS = Object.freeze({
  PLAYER_CORP_OPS_OFF: "Operations are turned off in this build.",
  PLAYER_CORP_REQUIRED: "Join or found a player corporation first.",
  PLAYER_CORP_CEO_REQUIRED: "Only the CEO runs ops.",
  PLAYER_CORP_OP_NOT_FOUND: "No such op.",
  PLAYER_CORP_OP_WRONG_STATUS: "The op is not at a stage that allows that.",
  PLAYER_CORP_OP_STAGING_INVALID: "That staging system or belt is not valid.",
  PLAYER_CORP_OP_BELT_REQUIRED: "Pick a belt first: choose one in the Belt list (Send the squad), then press Mine.",
  PLAYER_CORP_OP_RECALL_PENDING: "Recall pending: the crew is still banking its ore. No new orders until it is home.",
  PLAYER_CORP_OP_NO_SITE_HERE: "This system has no belt or ore anomaly to mine.",
  PLAYER_CORP_OP_NO_BELT: "That system has no asteroid belt to mine.",
  PLAYER_CORP_OP_LIMIT: "Your corporation already has the most open ops it may.",
  PLAYER_CORP_OP_TIME_INVALID: "Give a time in the future.",
  PLAYER_CORP_OP_ROLE_INVALID: "That fleet role has no slot on this op.",
  PLAYER_CORP_OP_SLOT_FULL: "That slot is full.",
  PLAYER_CORP_OP_SQUAD_NOT_FOUND: "No such squad.",
  PLAYER_CORP_OP_ORDER_INVALID: "Squad orders are mine, haul, escort and standby (engage and standby on a fleet op or roam).",
  PLAYER_CORP_OP_NOT_LIVE: "That squad has no ships on grid.",
  PLAYER_CORP_OP_TARGET_NOT_ROCK: "That target is not an asteroid on the op's grid.",
  PLAYER_CORP_OP_TYPE_INVALID: "That only applies to a fleet op or a roam.",
  PLAYER_CORP_OP_ROE_INVALID: "Rules are npcs, avoid, or below a hull size (destroyer and up).",
  PLAYER_CORP_OP_SHARE_INVALID: "Give a share from 0 to 100 percent.",
  PLAYER_CORP_OP_NOT_HOLD: "Only a fleet op that holds a system has a time limit.",
  PLAYER_CORP_OP_LIMIT_INVALID: "Give a limit from 10 to 480 minutes.",
  PLAYER_CORP_OP_ESCAPE_INVALID: "Say on or off.",
  PLAYER_CORP_OP_ESCAPE_UNAVAILABLE: "Hulls cannot warp out on this server yet: LU has no pilot brain for corp hulls.",
  PLAYER_CORP_OP_TARGET_INVALID: "No such target in that system.",
  PLAYER_CORP_OP_NO_TARGET: "That system has no target of that kind.",
  PLAYER_CORP_OP_ROUTE_INVALID: "That route does not follow the gates, or is too long.",
  PLAYER_CORP_MEMBER_NOT_FOUND: "No such NPC member in your corporation.",
  PLAYER_CORP_OP_SHIPS_REQUIRED: "Pick the ships to order.",
  PLAYER_CORP_OP_FORMATION_INVALID: "Formations are doctrine, line and brawl.",
  PLAYER_CORP_OP_ALREADY_PRIMARY: "That ship is already the primary.",
  PLAYER_CORP_OP_MEMBERS_REQUIRED: "Pick between 1 and 40 members.",
  PLAYER_CORP_OP_MEMBER_NOT_ON_OP: "None of those members is out on the op.",
  PLAYER_CORP_OP_MINERS_LIVE: "A mining op's members on grid go home with the op: recall it instead.",
  PLAYER_CORP_OP_ALREADY_THERE: "The op is already in that system.",
  PLAYER_CORP_OP_SITE_UNAVAILABLE: "That ore site is gone or taken; pick another.",
  PLAYER_CORP_OP_OUT_OF_RANGE: "That system is too many jumps away.",
  PLAYER_CORP_CAREER_HOLD_PENDING: "The squad is still signing on to the op. Wait a few seconds and press again.",
  PLAYER_CORP_MINING_CYCLE_PENDING: "The squad is finishing its current mining cycle. Wait a moment and press again.",
  PLAYER_CORP_LIVE_LOSS_PENDING: "A ship loss on this op is still being settled. Press again in a moment.",
  PLAYER_CORP_OP_STAGING_STATION_MISSING: "The op's staging system has no station for the squad to dock at.",
  PLAYER_CORP_FLIGHT_ON_ANOTHER_OP: "A pilot is already flying for another op.",
  PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE: "A pilot has no legal gate route to that system.",
  PLAYER_CORP_FLIGHT_ETA_UNAVAILABLE: "A pilot's flight has no arrival time yet. Try again in a moment.",
  PLAYER_CORP_FLIGHTS_UNAVAILABLE: "Corp flights are not running on this server.",
  PLAYER_CORP_FLIGHT_UNAVAILABLE: "A pilot has no flight to send.",
  PLAYER_CORP_OP_TOO_WEAK: "The squad is too weak for that site (the op's log has the numbers): bring bigger or better-trained hulls, or pick an easier site.",
});

// Dev commands for the player's fleet control: the hulls an order names.
// "all", "squad:<id>", or characterIDs separated by commas.
function pickShips(op, token) {
  const ships = op.live && op.live.live ? op.live.ships : [];
  const text = String(token || "");
  if (text === "all") return ships;
  if (text.startsWith("squad:")) return ships.filter((ship) => ship.squadID === text.slice(6));
  const wanted = new Set(text.split(",").map(Number).filter(Boolean));
  return ships.filter((ship) => wanted.has(ship.characterID) || wanted.has(ship.entityID));
}

// "char:<characterID>" names a member's hull; a bare number is an entity ID.
function pickTarget(op, token) {
  const text = String(token || "");
  if (text.startsWith("char:")) {
    const ship = (op.live && op.live.ships || []).find((entry) => entry.characterID === Number(text.slice(5)));
    return ship ? ship.entityID : 0;
  }
  return Number(text) || 0;
}

function pickMembers(op, token) {
  const text = String(token || "");
  if (text === "all") return op.attendees.map((attendee) => attendee.characterID);
  if (text.startsWith("squad:")) return op.attendees.filter((attendee) => attendee.squadID === text.slice(6)).map((attendee) => attendee.characterID);
  return text.split(",").map(Number).filter(Boolean);
}

function describeHulls(op) {
  const live = op.live && op.live.live ? op.live : null;
  if (!live) return `${op.opID} has no hulls on grid.`;
  const names = new Map(op.attendees.map((attendee) => [attendee.characterID, attendee.name]));
  const lines = [`${op.opID} ${live.phase || "-"}, formation ${live.formation}, commander ${live.commanderID || "-"}, ` +
    `primary ${live.primaryID || "-"}, secondary ${live.secondaryID || "-"}, ${live.foes} foe(s)`];
  for (const ship of live.ships) {
    const order = ship.order
      ? `${ship.order.kind}${ship.order.targetID ? ` ${ship.order.targetID}` : ""}${ship.order.queued ? ` +${ship.order.queued}` : ""}`
      : "with the fleet";
    lines.push(`${ship.entityID} ${names.get(ship.characterID) || ship.characterID} [${ship.squadID}] ${order}` +
      `${ship.shootingID ? `, shooting ${ship.shootingID}` : ""}${ship.repairingID ? `, repairing ${ship.repairingID}` : ""}` +
      `${ship.escape ? `, escape: ${ship.escape}` : ""}`); // escape
  }
  return lines.join("\n");
}

function opError(result, fallback) {
  const errorMsg = result && result.errorMsg || "UNKNOWN";
  // a refusal that carries its own reason (a call refused for a squad too
  // weak for its site names both strengths) says it whole.
  const reason = result && result.data && typeof result.data.message === "string" ? result.data.message : "";
  if (reason) return { success: false, message: reason };
  return { success: false, message: OP_ERRORS[errorMsg] || `${fallback}: ${errorMsg}` };
}

function minutes(ms) {
  return `${Math.max(0, Math.round((Number(ms) || 0) / 60000))} min`;
}

function resolveOpID(corporationID, token) {
  const text = String(token || "").trim();
  if (!text) return "";
  return text.includes("-") ? text : `${corporationID}-${text}`;
}

function describeOpLine(op) {
  const slots = op.slots.map((slot) => `${slot.label} ${slot.used}/${slot.size}`).join(", ");
  const states = {};
  for (const attendee of op.attendees) states[attendee.state] = (states[attendee.state] || 0) + 1;
  const attendance = Object.entries(states).map(([state, count]) => `${count} ${state}`).join(", ") || "nobody yet";
  const live = op.live && op.live.live
    ? `; on grid: ${op.live.ships.length} hull(s)${op.live.foes !== undefined ? `, ${op.live.foes} foe(s)` : ""}`
    : "";
  if (op.type === "fleet" || op.type === "roam") {
    return `${op.opID} "${op.name}" ${op.type} ${op.status} ${combatWhere(op)}${holdLimitText(op)}; ${slots}; ${attendance}; ` + // holdLimitText
      `${combatLine(op)}${escapeText(op)}${live}`; // escapeText
  }
  return `${op.opID} "${op.name}" ${op.status} at ${op.staging.systemName} belt ${op.staging.beltID || "-"}; ` +
    `${slots}; ${attendance}; ${op.oreM3.toLocaleString("en-US")} m3 ore${live}`;
}

function isk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

function combatWhere(op) {
  if (op.route) {
    const stops = op.route.systems.map((system, index) => (index === op.route.index ? `[${system.name}]` : system.name));
    return `route ${stops.join(" > ")} (${op.route.phase})`;
  }
  const target = op.target || {};
  const left = target.kind !== "hold" && target.value ? `, ${isk(target.remainingValue)} of ${isk(target.value)} left` : "";
  return `at ${op.staging.systemName}: ${target.name || "hold"}${target.cleared ? " (cleared)" : left}`;
}

// a hold op's time limit, and what is left of it once it runs.
function holdLimitText(op) {
  // A hold op with no limit (playerCorpHoldLimitMinutes 0, no per-op limit) says so.
  if (!op.holdLimit) return op.type === "fleet" && op.target && op.target.kind === "hold" ? " (no time limit)" : "";
  const left = op.holdLimit.secondsLeft === null ? "" : `, ${Math.ceil(op.holdLimit.secondsLeft / 60)} min left`;
  return ` (time limit ${op.holdLimit.minutes} min${left})`;
}

function combatLine(op) {
  const combat = op.combat || {};
  return `rules: ${op.roeText}; share ${op.attendeeSharePercent}%; ${combat.kills || 0} kill(s), ` +
    `${isk(combat.bounty)} bounty, ${isk(combat.loot)} loot`;
}

function describeReport(report) {
  if (report.type === "fleet" || report.type === "roam") {
    const payment = report.payment || {};
    const paid = payment.done
      ? `corp ${isk(payment.corpShare)}, members ${isk(payment.memberShares)}`
      : `payout ${payment.note || "pending"}`;
    return `${report.opID} "${report.name}" (${report.type}): ${minutes(report.durationMs)}, ${report.attendance.length} attended, ` +
      `${combatWhere(report)}; ${combatLine(report)}; ${paid}; ${report.losses.length} lost` +
      `${report.srpOwed ? `, SRP owed ${report.srpOwed.toLocaleString("en-US")} ISK` : ""}${endedText(report)}${ammoText(report)}${warpOutText(report)}`; // ended, ammo, warp-outs
  }
  const ore = report.ore.map((entry) => `${entry.quantity.toLocaleString("en-US")} ${entry.name}`).join(", ") || "no ore";
  const where = report.deposit && report.deposit.delivered
    ? "into the corp hangar"
    : `not delivered (${report.deposit && report.deposit.note || "no ore"})`;
  return `${report.opID} "${report.name}": ${minutes(report.durationMs)}, ${report.attendance.length} attended, ` +
    `${ore} (${report.oreM3.toLocaleString("en-US")} m3, ~${report.oreValue.toLocaleString("en-US")} ISK) ${where}; ` +
    `${report.losses.length} lost${report.srpOwed ? `, SRP owed ${report.srpOwed.toLocaleString("en-US")} ISK` : ""}${endedText(report)}`; // ended
}

// how an op ended, and the ammo its fleet was short of.
function endedText(report) {
  return report.endWhy ? `; ended: ${String(report.endWhy)}` : "";
}

// the op's escape switch, and when the server cannot escape.
function escapeText(op) {
  const escape = op.escape;
  if (!escape) return "";
  if (!escape.available) return "; escape unavailable";
  return `; escape ${escape.on ? "on" : "off"}`;
}

// warp-outs in a report, with who warped out and who left damaged.
function warpOutText(report) {
  const escapes = report.escapes;
  if (!escapes || !(escapes.warpedOut > 0)) return "";
  const who = (report.attendance || [])
    .filter((entry) => entry.escapes > 0)
    .map((entry) => `${entry.name} ${entry.escapes}${entry.leftDamaged ? " (left damaged)" : ""}`)
    .join(", ");
  return `; ${escapes.warpedOut} warp-out${escapes.warpedOut === 1 ? "" : "s"}` +
    `${escapes.leftDamaged ? `, ${escapes.leftDamaged} left damaged` : ""}${who ? ` (${who})` : ""}`;
}

function ammoText(report) {
  return report.ammoShort > 0 ? `; ammo short: ${report.ammoShort} load${report.ammoShort === 1 ? "" : "s"} missing` : "";
}

function parseSlots(args) {
  const slots = {};
  for (const arg of args) {
    const [key, value] = String(arg).split("=");
    if (key && value !== undefined) slots[key.toLowerCase()] = Number(value);
  }
  return slots;
}

// create fleet [here|<systemID>] [site <siteID>|rats|hostile|hold] [name...]
// create roam [<n>|<systemID>,<systemID>,...] [name...]
function parseCombatCreate(type, args, hereSystemID) {
  let index = 0;
  if (type === "roam") {
    const token = String(args[index] || "");
    const request = { type, stagingSystemID: hereSystemID };
    if (/^\d+(,\d+)+$/.test(token)) {
      request.route = token.split(",").map(Number);
      index += 1;
    } else if (/^\d+$/.test(token)) {
      request.roamLength = Number(token);
      index += 1;
    }
    return { ...request, name: args.slice(index).join(" ") };
  }
  let stagingSystemID = hereSystemID;
  if (args[index] === "here") index += 1;
  else if (/^\d{6,}$/.test(args[index] || "")) { stagingSystemID = Number(args[index]); index += 1; }
  let target;
  const word = String(args[index] || "").toLowerCase();
  if (word === "site") {
    target = { siteID: args[index + 1] };
    index += 2;
  } else if (word === "rats" || word === "hostile" || word === "hold") {
    target = { kind: { rats: "rat_site", hostile: "hostile_site", hold: "hold" }[word] };
    index += 1;
  }
  return { type, stagingSystemID, ...(target ? { target } : {}), name: args.slice(index).join(" ") };
}

function executeOpsCommand(args, context = {}) {
  const { ops, corporationID, characterID } = context;
  if (!ops) return { success: false, message: "Operations are not running on this server." };
  if (!corporationID) return { success: false, message: "You are not in a corporation." };
  const [action, ...rest] = args;
  const base = { corporationID, requestedByCharacterID: characterID };
  if (!action || action === "list") {
    const described = ops.describe({ corporationID, characterID });
    if (!described.success) return opError(described, "Could not list ops");
    const lines = described.data.ops.map(describeOpLine);
    const reports = described.data.reports.slice(0, 3).map((report) => `report ${describeReport(report)}`);
    return { success: true, message: [`${lines.length} open op(s).`, ...lines, ...reports].join("\n") };
  }
  if (action === "help") return { success: true, message: OPS_HELP };
  if (action === "create" && (rest[0] === "fleet" || rest[0] === "roam")) {
    const result = ops.create({ ...base, ...parseCombatCreate(rest[0], rest.slice(1), context.systemID) });
    if (!result.success) return opError(result, "Could not draft the op");
    const op = result.data.op;
    const where = op.route
      ? `route ${op.route.systemIDs.join(" > ")}`
      : `${op.target.name}${op.target.kind === "hold" ? "" : ` (${op.target.kind.replace("_", " ")} ${op.target.siteID})`}`;
    return { success: true, message: `Drafted ${op.opID} "${op.name}": ${where}. Call it with /corpmember op call ${op.serial}.` };
  }
  if (action === "create") {
    let index = 0;
    let stagingSystemID = context.systemID;
    if (rest[index] === "here") index += 1;
    else if (/^\d+$/.test(rest[index] || "")) { stagingSystemID = Number(rest[index]); index += 1; }
    let stagingBeltID = 0;
    if (/^\d+$/.test(rest[index] || "")) { stagingBeltID = Number(rest[index]); index += 1; }
    const result = ops.create({ ...base, type: "mining", stagingSystemID, stagingBeltID, name: rest.slice(index).join(" ") });
    if (!result.success) return opError(result, "Could not draft the op");
    const op = result.data.op;
    return { success: true, message: `Drafted ${op.opID} "${op.name}" staged at belt ${op.staging.beltID}. Call it with /corpmember op call ${op.serial}.` };
  }
  if (action === "report") {
    const described = ops.describe({ corporationID, characterID });
    if (!described.success) return opError(described, "Could not read reports");
    const count = Math.max(1, Math.min(10, Math.trunc(Number(rest[0]) || 3)));
    const reports = described.data.reports.slice(0, count);
    return { success: true, message: reports.length ? reports.map(describeReport).join("\n") : "No after-action reports yet." };
  }
  const opID = resolveOpID(corporationID, rest[0]);
  const request = { ...base, opID };
  const findLive = () => {
    const described = ops.describe({ corporationID, characterID });
    return described.success ? described.data.ops.find((entry) => entry.opID === opID) || null : null;
  };
  let result;
  switch (action) {
    case "hulls": {
      const op = findLive();
      return op ? { success: true, message: describeHulls(op) } : opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
    }
    // ship <op> <order> <all|squad:<id>|chars> [target|char:<id>] [rangeKm] [queue]
    case "ship": {
      const op = findLive();
      if (!op) return opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
      const [, order, who, target, range, queue] = rest;
      const ships = pickShips(op, who).map((ship) => ship.entityID);
      result = ops.shipOrder({
        ...request,
        order,
        ships,
        targetID: pickTarget(op, target),
        ...(Number(range) >= 0 && range !== undefined && range !== "queue" ? { rangeMeters: Number(range) * 1000 } : {}),
        queue: queue === "queue" || range === "queue" || target === "queue",
      });
      if (!result || !result.success) return opError(result, "Order refused");
      return {
        success: true,
        message: `${order}: ${result.data.applied} hull(s)` +
          `${result.data.skipped && result.data.skipped.length ? `, skipped ${result.data.skipped.map((entry) => `${entry.entityID} (${entry.why})`).join(", ")}` : ""}.`,
      };
    }
    // fleet <op> primary|secondary <entityID> | clear | formation <doctrine|line|brawl>
    case "fleet": {
      const op = findLive();
      if (!op) return opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
      const [, order, value] = rest;
      result = ops.fleetOrder({ ...request, order, targetID: pickTarget(op, value), formation: value });
      if (!result || !result.success) return opError(result, "Order refused");
      return { success: true, message: `${opID}: ${order}${value ? ` ${value}` : ""}.` };
    }
    case "home": {
      const op = findLive();
      if (!op) return opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
      result = ops.sendHome({ ...request, characterIDs: pickMembers(op, rest[1]) });
      break;
    }
    case "join": {
      const op = findLive();
      if (!op) return opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
      result = ops.joinSquad({ ...request, squadID: rest[1], characterIDs: pickMembers(op, rest[2]) });
      break;
    }
    case "move":
      result = ops.moveOp({ ...request, solarSystemID: Number(rest[1]) || context.systemID });
      break;
    case "slots":
      result = ops.setSlots({ ...request, slots: parseSlots(rest.slice(1)) });
      break;
    case "range":
      if (!/^\d+$/.test(rest[1] || "")) return { success: false, message: "Give a number of jumps." };
      result = ops.setSlots({ ...request, jumpRange: Number(rest[1]) });
      break;
    case "who": {
      const preview = ops.eligibility(corporationID, opID);
      if (!preview) return opError({ errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }, "No such op");
      const strength = preview.strength;
      const lines = [
        ...(strength ? [`strength: squad ${strength.squad} against site ${strength.site}${strength.enough ? "" : " (too weak: the call will be refused or the site changed)"}`] : []),
        ...preview.attending.map((entry) => `attends: ${entry.name} (${entry.fleetRole}, ${entry.jumps === 0 ? "in system" : entry.jumps === null ? "far away" : `${entry.jumps} jump(s)`})`),
        ...preview.refused.map((entry) => `stays: ${entry.name}: ${entry.reason}`),
      ];
      return { success: true, message: lines.join("\n") || "No members." };
    }
    case "schedule": {
      const off = rest[1] === "off";
      const delay = Number(rest[1]);
      if (!off && !(delay > 0)) return { success: false, message: "Give minutes from now, or off." };
      result = ops.scheduleOp({ ...request, atMs: off ? null : Date.now() + delay * 60000 });
      break;
    }
    case "call":
      result = ops.callOp(request);
      break;
    case "reinforce":
      result = ops.reinforce(request);
      break;
    case "recall":
      result = ops.recall(request);
      break;
    case "close":
      result = ops.closeOp(request);
      break;
    case "role":
      result = ops.setFleetRole({ ...request, characterID: rest[1], fleetRole: rest[2] });
      break;
    case "roe":
      result = ops.setCombatRules({ ...request, roe: { mode: rest[1], ...(rest[1] === "below" ? { belowHullSize: rest[2] } : {}) } });
      break;
    case "share":
      if (!/^\d+$/.test(rest[1] || "")) return { success: false, message: OP_ERRORS.PLAYER_CORP_OP_SHARE_INVALID };
      result = ops.setCombatRules({ ...request, attendeeSharePercent: Number(rest[1]) });
      break;
    case "limit":
      if (!/^\d+$/.test(rest[1] || "")) return { success: false, message: OP_ERRORS.PLAYER_CORP_OP_LIMIT_INVALID };
      result = ops.setLimit({ ...request, minutes: Number(rest[1]) });
      if (result && result.success) {
        return { success: true, message: `${result.data.op.opID}: a hold op runs ${result.data.op.limitMinutes} min before it is recalled.` };
      }
      break;
    case "escape": {
      const word = String(rest[1] || "").toLowerCase();
      if (word !== "on" && word !== "off") return { success: false, message: OP_ERRORS.PLAYER_CORP_OP_ESCAPE_INVALID };
      result = ops.setEscape({ ...request, on: word === "on" });
      if (result && result.success) {
        return { success: true, message: `${result.data.op.opID}: hulls ${word === "on" ? "warp out when about to die" : "fight to the end"}.` };
      }
      break;
    }
    case "squad": {
      const [, squadID, order, targetKind, targetValue] = rest;
      result = ops.orderSquad({
        ...request,
        squadID,
        order,
        ...(targetKind === "rock" ? { targetID: Number(targetValue) } : {}),
        ...(targetKind === "belt" ? { beltID: Number(targetValue) } : {}),
      });
      break;
    }
    default:
      return { success: false, message: OPS_HELP };
  }
  if (!result || !result.success) return opError(result, `Could not ${action}`);
  const data = result.data || {};
  if (data.report) return { success: true, message: `Closed. ${describeReport(data.report)}` };
  const op = data.op;
  const extra = action === "call" || action === "reinforce"
    ? ` ${data.attending} member(s) answered${data.refused && data.refused.length ? `; ${data.refused.length} could not (see /corpmember op who ${op.serial})` : ""}.`
    : "";
  return { success: true, message: `${op.opID} is ${op.status}.${extra}` };
}

module.exports = {
  OPS_HELP,
  OP_ERRORS,
  executeOpsCommand,
};
