"use strict";

// Help calls (design sec 3, owner Idea 5 + escalation Q1-Q3, 29 Oct 2026): ONE response per attack.
//
//   report(args)      a victim of faction F was shot: open the call (attacker x faction) at the FIRST shot or join the live one.
//                     Wave 0 leaves at once (today's reserve() rules, partial allowed); wave 1 at +2 min, then every 5 min,
//                     each a class step heavier, <= 12 live wings per call, 3 live calls per faction and 24 in the world.
//                     b20 (owner 04 Nov 2026, SPEC-help-call-near-wings): a wave sends only NEAR wings (callEngine), and a wave
//                     time is only the EARLIEST moment: the next wave goes when every live wing of the call has FAILED (left,
//                     dead, the attacker escaped it, lost / sent home on the way, down 25 % since it landed); never while a sent
//                     wing travels or fights. Per call wing (memory only, the Monitor reads list()): state travelling | landed |
//                     fighting | failed | cancelled, failReason left | dead | escaped | lost | down25 | sent-home, etaAtMs.
//   guards go to the ATTACKER, not the victim: each wing engages the moment it lands (wingArrived); an in-system attacker move
//   re-aims them on his landing event (landed); he is hunted through gates <= 5 jumps by sightings of any F pilot (entered);
//   while he is docked 1-2 wings hold the undock and the others a stargate each (docked / undocked); the call ends when he is
//   5+ jumps away and unseen, docked 30 min, destroyed or logged off (then he stays marked for F 15 min).
//
// Everything here is memory only (nothing is written on a saved flight or actor). The engine side comes in through `d.ops`, so
// the rules run in unit tests against plain fakes; livingProtectionRuntime builds the real ops. OFF-GRID clock rule (31 Oct):
// every deadline in here reads d.now(), which the runtime binds to modApi.livingSimClock.simNow().
//
// Cost: report = one Map lookup by (faction, attacker); a wave = one reserve() over the faction's guard index; a sighting = one
// system-index lookup per attacker system change; one BFS per call; tick = O(live calls) <= 24. Player events are O(1) when no
// call names the player. Maps are bounded and a call leaves them when its wings are home.

const { PLAN, waveRank, waveDueAt, attackerKey, callKey, hunt } = require("./callPlan");

const PREFIX = "protection:call:";
const ESCAPED_MS = 2 * 60_000;   // a landed wing whose attacker left its system and was not re-found this long has failed
const WORN_SHARE = 0.75;         // a landed wing at or below this share of its own power at landing has failed (down25)
const OVERDUE_ETA = 3;           // a wing still travelling at this many times its pick ETA is logged once (diagnostic only)

function createCallManager(d) {
  const ops = d.ops;
  const now = d.now;
  const logger = d.log || null;
  const plan = { ...PLAN, ...(d.plan || {}) };

  // b22 B5 item 4: the shared hunt budget (sharedHuntBudget.js), optional. A call against a player who holds a live SMALL lease of
  // the call's faction may add helpers only into the free SMALL combat slots; every other call (no lease, BIG, another faction) is native.
  const budget = d.budget || null;
  const SMALL_TAG = ":small:";
  const generationOf = flightID => (ops.generationOf ? ops.generationOf(flightID) : 0);
  // H4: one budget Map.get per member (a call has one member unless a fleet joined); no lease anywhere = no get at all.
  function smallRec(call) {
    if (!budget || !budget.liveLeases()) return null;
    for (const member of call.members) {
      const rec = budget.smallOf(member);
      if (rec && rec.faction === call.factionID) return rec;
    }
    return null;
  }
  // A wing the call sent before the lease existed takes its slot the first time the SMALL cap is consulted (<= 12 wings).
  function adopt(call, rec) {
    for (const wing of liveWings(call)) budget.take(rec, wing.flightID, "combat", generationOf(wing.flightID), wing.ownerID || call.ownerID);
  }
  const callsAgainst = (characterID, factionID) => callsOf(characterID).filter(c => c.factionID === factionID).length;

  const calls = new Map();         // callID -> call (live and ending)
  const byKey = new Map();         // callKey -> live call
  const wingIndex = new Map();     // wing flightID -> callID
  const byCharacter = new Map();   // characterID -> Set(callID) of LIVE calls
  const liveByFaction = new Map(); // factionID -> number of live calls
  const marks = new Map();         // factionID -> Map(characterID -> expiresAtMs)
  const shipOwner = new Map();     // shipID -> characterID, rebuilt by markedShips()
  const refusedAt = new Map();     // callKey -> atMs of the last 'refused' line
  const victimCalls = new Map();   // victim flightID -> callID (the Monitor reads 'is this victim covered by a call')
  const reported = new Map();      // victim flightID -> atMs of its last report (its aggression row belongs to the call, whatever the cap said)
  let liveTotal = 0, sequence = 0, marksSwept = 0;
  // A wing's journey owner id outlives a restart (the journey is saved, the call is not): the id carries this manager's own random
  // tag so a new call can never be mistaken for the old one that sent the wing (the orphan check then sends that wing home).
  const epoch = Math.random().toString(36).slice(2, 8);

  function emit(line) {
    if (logger && typeof logger.info === "function") logger.info(line);
  }
  // flight= is on EVERY line: the victim flight for open/join/sighting/end, the wing's own for wing events.
  function line(call, flightID, event, extra = {}) {
    let text = `[LivingCall] flight=${flightID || call.firstVictim} id=${call.id} faction=${call.factionID} attacker=${call.label} event=${event}`;
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== "") text += ` ${k}=${v}`;
    emit(text);
  }

  const isLive = call => call && call.state === "live";
  const wingsOf = call => [...call.wings.values()];
  const liveWings = call => wingsOf(call).filter(w => w.role !== "returning");
  function bound(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  // ── opening and joining ──────────────────────────────────────────────────────────────────────────────────────────────
  function report(args) {
    const at = now();
    const factionID = Number(args && args.factionID) || 0;
    const characterID = Number(args && args.attackerCharacterID) || 0;
    const flightID = args && args.attackerFlightID ? String(args.attackerFlightID) : "";
    const victimFlightID = args && args.victimFlightID ? String(args.victimFlightID) : "";
    const systemID = Number(args && args.systemID) || 0;
    if (!factionID || !(characterID || flightID) || !victimFlightID || !systemID) return { callID: null };
    reported.delete(victimFlightID); reported.set(victimFlightID, at); bound(reported, 512);
    const fleetID = characterID ? Number(d.fleetOf ? d.fleetOf(characterID) : 0) || 0 : 0;
    const label = attackerKey({ fleetID, characterID, flightID });
    const key = callKey(factionID, label);
    const existing = byKey.get(key);
    if (existing) return join(existing, args, characterID, victimFlightID, systemID, at);
    return open({ args, key, label, factionID, fleetID, characterID, flightID, victimFlightID, systemID, at });
  }

  function refuse(key, label, factionID, victimFlightID, reason, at) {
    const last = refusedAt.get(key);
    if (last !== undefined && at - last < plan.refusedLogMs) return;
    refusedAt.set(key, at);
    bound(refusedAt, 256);
    emit(`[LivingCall] flight=${victimFlightID} id=none faction=${factionID} attacker=${label} event=refused reason=${reason}`);
  }

  const shipKeyOf = args => String(args.attackerEntityID || args.attackerCharacterID || args.attackerFlightID || 0);

  function open({ args, key, label, factionID, fleetID, characterID, flightID, victimFlightID, systemID, at }) {
    if (liveTotal >= plan.worldCalls) { refuse(key, label, factionID, victimFlightID, "cap", at); return { callID: null, refused: "cap" }; }
    if ((liveByFaction.get(factionID) || 0) >= plan.perFactionCalls) {
      refuse(key, label, factionID, victimFlightID, "cap", at); return { callID: null, refused: "cap" };
    }
    const id = `call-${++sequence}`;
    const shipKey = shipKeyOf(args);
    const profile = ops.attackerProfile(args) || { strength: 0, cls: null };
    const session = characterID ? ops.session(characterID) : null;
    // The owner id of a call opened while its player holds a SMALL lease carries ':small:' (no new saved field): a restart retires it.
    // ONE budget read for the whole open (the owner tag, the preWing and wave 0 all use it).
    const leasedRec = characterID && budget && budget.liveLeases() ? budget.smallOf(characterID) : null;
    const smallRec0 = leasedRec && leasedRec.faction === factionID ? leasedRec : null;
    const smallLeased = Boolean(smallRec0);
    const call = {
      id, key, label, factionID, fleetID, attackerFlightID: flightID,
      kind: characterID ? "player" : "npc", ownerID: `${PREFIX}${epoch}:${id}${smallLeased ? SMALL_TAG : ""}`,
      members: new Set(characterID ? [characterID] : []),
      attackSystemID: systemID, attackedLawful: ops.isLawful(systemID),
      attackers: new Map([[shipKey, profile.strength || 0]]),
      strength: profile.strength || 0, attackerClass: profile.cls || null,
      attackerEntityIDs: new Set(args.attackerEntityID ? [Number(args.attackerEntityID)] : []),
      attacker: { characterID, shipID: Number(session && session.shipID) || 0, systemID, position: args.position || null,
        docked: null, leftAtMs: null, undockEngageAtMs: 0, movedAtMs: at },
      target: { systemID, viaGateID: 0 },
      victims: new Map([[victimFlightID, String(args.victimRole || "")]]), firstVictim: victimFlightID,
      fighters: new Set(args.leaver ? [victimFlightID] : []),   // wings that left a fight under C1; they rejoin the first wave to land
      
      openedAtMs: at, lastReportAtMs: at, waveIndex: 0, nextWaveAtMs: at,
      wings: new Map(), sightings: [], dist: null, state: "live", endedAtMs: 0, endReason: "",
      failedWings: new Map(),   // the wings the call lost (gone from wings), with their failReason; <= maxWings, the Monitor's read
    };
    // The hunt radius: one walk of the gates, never into highsec when the attack was in low/null.
    call.dist = hunt(systemID, ops.neighbors, plan.huntJumps, other => call.attackedLawful || !ops.isLawful(other));
    calls.set(id, call); byKey.set(key, call);
    victimCalls.set(victimFlightID, id);
    for (const member of call.members) indexCharacter(member, call);
    liveTotal++;
    liveByFaction.set(factionID, (liveByFaction.get(factionID) || 0) + 1);
    if (liveTotal === 1 && d.events) d.events.attach(api);
    line(call, victimFlightID, "open", { system: systemID, role: args.victimRole, source: args.source });
    // A wing that is already fighting him (a patrol that met a marked attacker) is the call's first wing.
    if (args.preWing && smallRec0 && !budget.take(smallRec0, String(args.preWing.flightID), "combat", generationOf(String(args.preWing.flightID)), call.ownerID)) {
      line(call, victimFlightID, "wave", { wave: 0, reason: "small-cap" });
    } else if (args.preWing) {
      call.wings.set(String(args.preWing.flightID), { flightID: String(args.preWing.flightID), ownerID: args.preWing.ownerID || call.ownerID,
        wave: 0, role: "hunt", dest: { systemID, anchorID: 0 }, arrived: true, arrivedSystem: systemID, landedAtMs: at,
        landedPower: powerOf(String(args.preWing.flightID)), state: "fighting", failReason: null, etaAtMs: at });
      wingIndex.set(String(args.preWing.flightID), id);
    }
    sendWave(call, 0, at, smallRec0);
    call.waveIndex = 1;
    call.nextWaveAtMs = waveDueAt(at, 1);
    return { callID: id, opened: true };
  }

  function join(call, args, characterID, victimFlightID, systemID, at) {
    call.lastReportAtMs = at;
    if (characterID && !call.members.has(characterID) && call.members.size < plan.maxMembers) {
      call.members.add(characterID); indexCharacter(characterID, call);
    }
    if (args.leaver && call.fighters.size < plan.maxVictims) call.fighters.add(victimFlightID);
    if (!call.victims.has(victimFlightID) && call.victims.size < plan.maxVictims) {
      call.victims.set(victimFlightID, String(args.victimRole || ""));
      victimCalls.set(victimFlightID, call.id);
      line(call, victimFlightID, "join", { system: systemID, role: args.victimRole });
    }
    // Only a NEW attacking ship is measured (a hull lookup); the hundredth hit of the same one costs a Map lookup.
    const shipKey = shipKeyOf(args);
    if (!call.attackers.has(shipKey) && call.attackers.size < plan.maxMembers) {
      const profile = ops.attackerProfile(args);
      if (profile) {
        call.attackers.set(shipKey, profile.strength || 0);
        call.strength = [...call.attackers.values()].reduce((sum, v) => sum + v, 0);
        call.attackerClass = ops.highestClass([call.attackerClass, profile.cls]);
      }
    }
    if (args.attackerEntityID && call.attackerEntityIDs.size < 64) call.attackerEntityIDs.add(Number(args.attackerEntityID));
    // A shot in another system: he is there now.
    if (characterID && systemID !== call.attacker.systemID) {
      moveAttacker(call, systemID, at); call.attacker.docked = null; call.attacker.position = args.position || null;
      noteSighting(call, systemID, 0, at, "hit");
    } else if (args.position) call.attacker.position = args.position;
    return { callID: call.id, joined: true };
  }

  function indexCharacter(characterID, call) {
    let set = byCharacter.get(characterID);
    if (!set) byCharacter.set(characterID, set = new Set());
    set.add(call.id);
  }
  function unindexCall(call) {
    for (const member of call.members) {
      const set = byCharacter.get(member);
      if (set) { set.delete(call.id); if (!set.size) byCharacter.delete(member); }
    }
    if (byKey.get(call.key) === call) byKey.delete(call.key);
    for (const victimID of call.victims.keys()) if (victimCalls.get(victimID) === call.id) victimCalls.delete(victimID);
    liveTotal--;
    const left = (liveByFaction.get(call.factionID) || 1) - 1;
    if (left > 0) liveByFaction.set(call.factionID, left); else liveByFaction.delete(call.factionID);
    if (liveTotal === 0 && d.events) d.events.detach();
  }
  const callsOf = characterID => {
    const set = byCharacter.get(Number(characterID));
    if (!set) return [];
    const list = [];
    for (const id of set) { const call = calls.get(id); if (isLive(call)) list.push(call); }
    return list;
  };

  // ── where the wings go ───────────────────────────────────────────────────────────────────────────────────────────────
  function destinationFor(call) {
    const a = call.attacker;
    if (a.docked && a.docked.stationID) return { systemID: a.docked.systemID, anchorID: a.docked.stationID };
    const systemID = call.target.systemID;
    const anchorID = call.target.viaGateID ||
      ops.anchorNear(systemID, systemID === a.systemID ? a.position : null) || 0;
    return anchorID ? { systemID, anchorID } : null;
  }

  // ── waves ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function sendWave(call, index, at, known) {
    const live = liveWings(call).length;
    let limit = Math.min(plan.waveWings, plan.maxWings - live);
    const small = known !== undefined ? known : smallRec(call);
    if (small) { adopt(call, small); limit = Math.min(limit, budget.free(small).combat); }
    if (limit <= 0) { line(call, call.firstVictim, "wave", { wave: index, reason: "cap" }); return []; }
    const destination = destinationFor(call);
    if (!destination) { line(call, call.firstVictim, "wave", { wave: index, reason: "no-destination" }); return []; }
    const request = {
      call, victimFlightID: call.firstVictim, destination, reach: { systemID: call.attackSystemID },
      ownerID: call.ownerID, wave: index, limit, at, ...(small ? { smallFree: limit } : {}),
      required: index === 0 ? Math.max(1, call.strength * 1.25) : Number.MAX_SAFE_INTEGER,
      attackerClass: call.attackerClass, strength: call.strength,
      stepRank: index === 0 ? null : waveRank(call.attackerClass ? call.attackerClass.effective : 0, index),
    };
    let picked = ops.pickWings(request) || [];
    if (small) picked = picked.filter(flightID => budget.take(small, flightID, "combat", generationOf(flightID), call.ownerID));
    for (const flightID of picked) {
      const etaAtMs = request.etaAtMs && request.etaAtMs.has(flightID) ? request.etaAtMs.get(flightID) : null;
      call.wings.set(flightID, { flightID, ownerID: call.ownerID, wave: index, role: "hunt", dest: destination, arrived: false,
        state: "travelling", failReason: null, etaAtMs, pickedAtMs: at });
      wingIndex.set(flightID, call.id);
      line(call, flightID, "wave", { wave: index, to: `${destination.systemID}/${destination.anchorID}`, ship: ops.hullOf(flightID),
        eta: etaAtMs !== null ? Math.ceil((etaAtMs - at) / 1000) : undefined });
    }
    // no near wing at all (none within 5 jumps / 15 min): one line per wave time, the next wave time still applies
    if (!picked.length) line(call, call.firstVictim, "wave", { wave: index, reason: request.near === 0 ? "no-near-wing" : "no-wing" });
    else if (call.attacker.docked) campDock(call, at);
    return picked;
  }

  // ── sightings and the hunt ───────────────────────────────────────────────────────────────────────────────────────────
  const distanceOf = (call, systemID) => call.dist.get(Number(systemID));

  function noteSighting(call, systemID, viaGateID, at, reason) {
    if (distanceOf(call, systemID) === undefined) return false;
    call.sightings.push({ systemID, atMs: at, viaGateID: viaGateID || 0 });
    while (call.sightings.length > plan.sightingRing) call.sightings.shift();
    call.target = { systemID, viaGateID: viaGateID || 0 };
    line(call, call.firstVictim, "sighting", { system: systemID, via: viaGateID || undefined, reason });
    retarget(call, at, "sighting");
    return true;
  }

  // Send every hunting wing after the attacker's latest known place. A wing that fired follows through a gate only after its
  // 60 s weapons timer; the others go at once. Every path is checked by the guard-reach rule (eligibleRoute).
  function retarget(call, at, reason) {
    if (call.attacker.docked) return;          // a docked attacker is camped, not hunted (campDock)
    const destination = destinationFor(call);
    if (!destination) return;
    for (const wing of liveWings(call)) {
      wing.role = "hunt";
      redirectWing(call, wing, destination, at, reason);
    }
  }

  function sameDest(a, b) { return a && b && Number(a.systemID) === Number(b.systemID) && Number(a.anchorID) === Number(b.anchorID); }

  function redirectWing(call, wing, destination, at, reason) {
    if (sameDest(wing.dest, destination)) return;
    const where = ops.wingPos(wing.flightID);
    if (!where) return;
    // A hunt in the system the wing is already in: it follows him on grid (landed), not through a journey. A camp spot is a
    // place of its own, so that one is always flown.
    if (reason !== "dock-camp" && where.systemID === destination.systemID && where.arrived && wing.dest && wing.dest.systemID === destination.systemID) {
      wing.dest = destination; return;
    }
    const wait = where.systemID !== destination.systemID ? ops.weaponsTimerLeftMs(wing.flightID) : 0;
    if (wait > 0) {
      wing.followAtMs = at + wait;
      line(call, wing.flightID, "hunt", { reason: "timer-wait", wait: Math.ceil(wait / 1000) });
      return;
    }
    wing.followAtMs = 0;
    if (!ops.routeOk(wing.flightID, call.firstVictim, destination)) {
      line(call, wing.flightID, "hunt", { reason: "route-refused", to: `${destination.systemID}/${destination.anchorID}` });
      return;
    }
    if (!ops.redirect(wing.flightID, wing.ownerID, destination, at)) {
      line(call, wing.flightID, "hunt", { reason: "redirect-failed", to: `${destination.systemID}/${destination.anchorID}` });
      return;
    }
    wing.dest = destination; wing.arrived = false;
    if (!hasFailed(wing)) setState(wing, "travelling");
    line(call, wing.flightID, "hunt", { to: `${destination.systemID}/${destination.anchorID}`, reason });
  }

  // ── player events (BASE) ─────────────────────────────────────────────────────────────────────────────────────────────
  function endedOnCapsule(call, shipID, groupID, at) {
    const a = call.attacker;
    if (a.docked || !a.shipID || !shipID || Number(shipID) === Number(a.shipID) || Number(groupID) !== 29) return false;
    endCall(call, "destroyed", at, false);
    return true;
  }

  function onEntered(characterID, shipID, systemID, fromGateID, groupID) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) {
      if (endedOnCapsule(call, shipID, groupID, at)) continue;
      const a = call.attacker;
      if (shipID) a.shipID = shipID;
      moveAttacker(call, systemID, at); a.leftAtMs = null; a.position = null;
      if (a.docked) clearDocked(call, at, "undock");
      const dist = distanceOf(call, systemID);
      const seen = ops.pilotsOfFaction(systemID, call.factionID) > 0;
      if (dist !== undefined && seen) noteSighting(call, systemID, fromGateID, at, fromGateID ? "gate" : "undock");
      if ((dist === undefined || dist >= plan.huntJumps) && !seen) endCall(call, "escaped", at, true);
    }
  }

  function onLeft(characterID) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) call.attacker.leftAtMs = at;
  }

  function onDocked(characterID, stationID, systemID) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) {
      const a = call.attacker;
      a.leftAtMs = null; moveAttacker(call, Number(systemID) || 0, at);
      a.docked = { stationID: Number(stationID) || 0, systemID: Number(systemID) || 0, atMs: at };
      line(call, call.firstVictim, "camp", { reason: "docked", station: stationID, system: systemID });
      campDock(call, at);
    }
  }

  function clearDocked(call, at, reason) {
    const a = call.attacker;
    if (!a.docked) return;
    const wasLoggedOff = a.docked.loggedOff === true;
    a.docked = null;
    // His undock protection ends first; the wings that hold the undock then engage.
    a.undockEngageAtMs = wasLoggedOff ? at : at + plan.undockProtectionMs;
    line(call, call.firstVictim, "camp", { reason });
  }

  function onUndocked(characterID, shipID, systemID, groupID) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) {
      if (endedOnCapsule(call, shipID, groupID, at)) continue;
      if (shipID) call.attacker.shipID = shipID;
      moveAttacker(call, systemID, at); call.attacker.leftAtMs = null;
      if (call.attacker.docked) clearDocked(call, at, "undock");
    }
  }

  function onLanded(characterID, systemID) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) {
      moveAttacker(call, systemID, at);
      if (call.attacker.docked || at < call.attacker.undockEngageAtMs) continue;
      engageHere(call, systemID, at);
    }
  }

  // ── engaging ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  // Every arrived, materialised wing of the call in this system goes at the attacker's ship(s) in it.
  function engageHere(call, systemID, at, only) {
    const here = [];
    for (const wing of liveWings(call)) {
      if (only && wing !== only) continue;
      const where = ops.wingPos(wing.flightID);
      if (where && where.systemID === systemID && where.materialized && where.arrived) here.push(wing);
    }
    if (!here.length) return false;
    const targets = call.kind === "player" ? ops.attackerShips(call, systemID) : ops.npcAttackers(call, systemID);
    if (!targets.length) return false;
    ops.engage(call, here.map(w => w.flightID), targets, at);
    for (const wing of here) {
      if (!hasFailed(wing)) setState(wing, "fighting");
      if (wing.engagedSystem === systemID && at - (wing.engagedAt || 0) < 60_000) continue;
      wing.engagedSystem = systemID; wing.engagedAt = at;
      line(call, wing.flightID, "engage", { wave: wing.wave, ship: ops.hullOf(wing.flightID), target: targets[0] });
    }
    return true;
  }

  // A wing's journey ended (status arrived) or it just materialised: engage on its own, without waiting for any other wing.
  function wingArrived(flightID) {
    const call = calls.get(wingIndex.get(String(flightID)));
    if (!isLive(call)) return;
    const wing = call.wings.get(String(flightID));
    if (!wing) return;
    const at = now();
    const where = ops.wingPos(wing.flightID);
    if (!where) return;
    if (!wing.arrived || wing.arrivedSystem !== where.systemID) {
      wing.arrived = true; wing.arrivedSystem = where.systemID;
      // the 25 % is counted from the wing's own power as it lands (a wing that lands already damaged starts from there)
      wing.landedAtMs = at; wing.landedPower = powerOf(wing.flightID);
      if (!hasFailed(wing)) setState(wing, "landed");
      line(call, wing.flightID, "arrive", { wave: wing.wave, system: where.systemID, ship: ops.hullOf(wing.flightID) });
    }
    const a = call.attacker;
    if (a.docked || a.systemID !== where.systemID || at < a.undockEngageAtMs) return;
    if (!engageHere(call, where.systemID, at, wing)) return;
    rejoinLeavers(call, where.systemID, at);
  }

  // The fighters that left a fight under C1 and are still on this grid fight again beside the first wave that lands, under the call's
  // licence (they join its wings; nothing else about them changes).
  function rejoinLeavers(call, systemID, at) {
    if (!call.fighters.size) return;
    const targets = call.kind === "player" ? ops.attackerShips(call, systemID) : ops.npcAttackers(call, systemID);
    if (!targets.length) return;
    const small = smallRec(call);
    if (small) adopt(call, small);
    for (const flightID of [...call.fighters]) {
      const where = ops.wingPos(flightID);
      if (!where || where.systemID !== systemID || !where.materialized) continue;
      call.fighters.delete(flightID);
      // SMALL: only the same hull of the same sortie (its own slot), or a free slot; a recovered hull (new generation) is not admitted.
      if (small && !budget.rejoin(small, flightID, generationOf(flightID)) && !budget.take(small, flightID, "combat", generationOf(flightID), null)) continue;
      if (call.wings.has(flightID) || !ops.rejoin(call, flightID, targets, at)) continue;
      call.wings.set(flightID, { flightID, ownerID: null, wave: 0, role: "rejoined", dest: null, arrived: true, engagedSystem: systemID, engagedAt: at,
        arrivedSystem: systemID, landedAtMs: at, landedPower: powerOf(flightID), state: "fighting", failReason: null, etaAtMs: at });
      wingIndex.set(flightID, call.id);
      line(call, flightID, "engage", { reason: "rejoin", ship: ops.hullOf(flightID) });
    }
  }

  // ── a docked attacker: camp the undock and the gates ────────────────────────────────────────────────────────────────
  function campDock(call, at) {
    const dock = call.attacker.docked;
    if (!dock || !dock.stationID) return;
    const wings = liveWings(call).map(w => ({ w, jumps: ops.jumpsTo(w.flightID, dock.systemID) }))
      .filter(row => Number.isFinite(row.jumps)).sort((x, y) => x.jumps - y.jumps);
    const undock = wings.slice(0, plan.undockCampWings), rest = wings.slice(plan.undockCampWings);
    const gates = ops.gates(dock.systemID, dock.stationID);
    for (const { w } of undock) {
      w.role = "undock-camp";
      redirectWing(call, w, { systemID: dock.systemID, anchorID: dock.stationID }, at, "dock-camp");
      line(call, w.flightID, "camp", { reason: "undock", station: dock.stationID, system: dock.systemID });
    }
    rest.forEach(({ w }, index) => {
      const gateID = gates[index];
      if (!gateID) return;       // more wings than gates: the rest hold where they are
      w.role = "gate-camp";
      redirectWing(call, w, { systemID: dock.systemID, anchorID: gateID }, at, "dock-camp");
      line(call, w.flightID, "camp", { reason: "gate", gate: gateID, system: dock.systemID });
    });
  }

  // ── ending ───────────────────────────────────────────────────────────────────────────────────────────────────────────
  // reason: escaped | docked-30min | logged-off (he stays marked 15 min) | destroyed | attacker-gone (an LU raider is gone).
  function endCall(call, reason, at, mark) {
    if (!isLive(call)) return;
    call.state = "ending"; call.endedAtMs = at; call.endReason = reason;
    line(call, call.firstVictim, "end", { reason, wings: call.wings.size });
    const wings = wingsOf(call);
    for (const wing of wings) {
      if (wing.ownerID) ops.returnHome(wing.flightID, wing.ownerID, at);
      wing.role = "returning"; wing.state = "cancelled";
    }
    ops.clearOrders(call);
    // #378: his ship is gone (only his pod is left, which LU never shoots): the wings stop fighting him now, not when the 60 s
    // aggression grace of his last hit runs out, so their journey home flies at once (after the orders are cleared above).
    if (reason === "destroyed" && typeof ops.releaseWing === "function") for (const wing of wings) ops.releaseWing(call, wing.flightID, at);
    if (mark) for (const member of call.members) setMark(call.factionID, member, at + plan.markMs);
    unindexCall(call);
    // Item 4: its wings' SMALL slots are spent; the hunt's END is re-checked for the members of THIS call only (H2).
    if (budget && budget.liveLeases()) for (const member of call.members) {
      const rec = budget.get(member);
      if (!rec || !rec.lease || rec.faction !== call.factionID) continue;
      if (rec.mode === "small") for (const wing of wings) budget.spend(rec, wing.flightID);
      if (rec.coordEnded) budget.tryEnd(member, callsAgainst(member, call.factionID), at);
    }
  }

  function setMark(factionID, characterID, expiresAtMs) {
    let own = marks.get(factionID);
    if (!own) marks.set(factionID, own = new Map());
    own.delete(characterID);          // a new escape restarts the 15 min
    own.set(characterID, expiresAtMs);
    let total = 0; for (const m of marks.values()) total += m.size;
    while (total > plan.maxMarks) {   // oldest first
      for (const m of marks.values()) { if (m.size) { m.delete(m.keys().next().value); total--; break; } }
    }
  }

  // The marked attackers' CURRENT ships, in the shape protection's meetings() already reads: factionID -> Map(shipID -> expiry).
  function markedShips(at) {
    const out = new Map();
    shipOwner.clear();
    for (const [factionID, own] of marks) {
      for (const [characterID, expires] of own) {
        if (at >= expires) { own.delete(characterID); continue; }
        const shipID = Number((ops.session(characterID) || {}).shipID) || 0;
        if (!shipID) continue;
        if (!out.has(factionID)) out.set(factionID, new Map());
        out.get(factionID).set(shipID, expires);
        shipOwner.set(shipID, characterID);
      }
      if (!own.size) marks.delete(factionID);
    }
    return out;
  }

  // A free F patrol met a marked attacker (protection.meetings): it fights him and the meeting opens a NEW call.
  function meeting(factionID, patrolFlightID, ownerID, shipIDs, systemID) {
    const shipID = shipIDs.find(id => shipOwner.has(id));
    const characterID = shipID ? shipOwner.get(shipID) : 0;
    if (!characterID) return { callID: null };
    return report({ factionID, victimFlightID: patrolFlightID, victimRole: "patrol", attackerCharacterID: characterID,
      attackerShipTypeID: 0, systemID, source: "mark", preWing: { flightID: patrolFlightID, ownerID } });
  }

  // ── how the sent wings are doing (b20, owner answer 04 Nov 2026) ──────────────────────────────────────────────────────
  const setState = (wing, state, failReason = null) => { wing.state = state; wing.failReason = failReason; };
  // A failure sticks, except "escaped": a wing re-aimed after him (a sighting) is hunting again.
  const hasFailed = wing => wing.state === "failed" && wing.failReason !== "escaped";
  const powerOf = flightID => { const p = ops.wingPower ? Number(ops.wingPower(flightID)) : NaN; return Number.isFinite(p) ? p : null; };
  function markFailed(call, wing, reason) {
    if (wing.state === "failed" && wing.failReason === reason) return;
    setState(wing, "failed", reason);
    line(call, wing.flightID, "failed", { wave: wing.wave, reason });
  }
  function moveAttacker(call, systemID, at) {
    const a = call.attacker;
    if (Number(systemID) !== Number(a.systemID)) a.movedAtMs = at;
    a.systemID = systemID;
  }

  // O(1) per wing, every tick (<= 12): how many wings are still on their way (they hold the next wave), unless a journey was sent home
  // (sent-home); a landed wing whose attacker left its system and was not re-found within 2 min has failed (escaped). A wing still
  // travelling at 3x its pick ETA is logged once (no state change; a stuck wing is a movement defect).
  function holdingWings(call, at) {
    let holding = 0;
    const a = call.attacker;
    for (const wing of liveWings(call)) {
      if (hasFailed(wing)) continue;
      const where = wing.ownerID ? ops.wingPos(wing.flightID) : null;
      if (where && (where.status === "returning" || where.status === "returned")) {
        markFailed(call, wing, wing.arrived ? "left" : "sent-home"); continue;
      }
      if (!wing.arrived) {
        if (wing.etaAtMs > wing.pickedAtMs && !wing.overdueLogged && at - wing.pickedAtMs > OVERDUE_ETA * (wing.etaAtMs - wing.pickedAtMs)) {
          wing.overdueLogged = true;
          line(call, wing.flightID, "overdue", { wave: wing.wave, eta: Math.ceil((wing.etaAtMs - wing.pickedAtMs) / 1000) });
        }
        holding++; continue;
      }
      if (!a.docked && wing.arrivedSystem && Number(a.systemID) !== Number(wing.arrivedSystem) &&
        at - Math.max(a.movedAtMs || 0, wing.landedAtMs || 0) >= ESCAPED_MS) { markFailed(call, wing, "escaped"); continue; }
      if (wing.state === "failed") setState(wing, "landed");   // he came back to it
    }
    return holding;
  }
  // Only when no wing is on its way and the wave is due: one own-power read per landed wing (<= 12; the F1c share). Dead (power 0)
  // or down 25 % since landing = failed. True when every live wing has failed (or the call has none).
  function allFailed(call) {
    let alive = false;
    for (const wing of liveWings(call)) {
      if (wing.state === "failed") continue;
      const power = powerOf(wing.flightID);
      if (power !== null && power <= 0) markFailed(call, wing, "dead");
      else if (power !== null && wing.landedPower > 0 && power <= WORN_SHARE * wing.landedPower) markFailed(call, wing, "down25");
      else alive = true;
    }
    return !alive;
  }

  // ── the clock ────────────────────────────────────────────────────────────────────────────────────────────────────────
  function tick(at = now()) {
    for (const call of [...calls.values()]) {
      if (call.state === "ending") { sweepEnding(call, at); continue; }
      watchAttacker(call, at);
      if (!isLive(call)) continue;
      // a wing that is gone (destroyed, or its journey ended) no longer counts against the 12; it has failed (the Monitor keeps it)
      for (const wing of wingsOf(call)) {
        if (wing.ownerID && wing.role !== "returning" && !ops.owned(wing.flightID, wing.ownerID)) {
          markFailed(call, wing, wing.arrived ? (ops.wingPos(wing.flightID) ? "left" : "dead") : "lost");
          const rec = budget && budget.liveLeases() ? smallRec(call) : null;
          if (rec) budget.spend(rec, wing.flightID);
          call.failedWings.delete(wing.flightID); call.failedWings.set(wing.flightID, wing);
          bound(call.failedWings, plan.maxWings);
          call.wings.delete(wing.flightID); wingIndex.delete(wing.flightID);
        }
      }
      const holding = holdingWings(call, at);
      // wings waiting out their weapons timer follow now
      let followed = false;
      for (const wing of liveWings(call)) {
        if (wing.followAtMs && at >= wing.followAtMs) { wing.followAtMs = 0; followed = true; }
      }
      if (followed) retarget(call, at, "timer");
      // his undock protection ended: the wings in his system go at him
      if (call.attacker.undockEngageAtMs && at >= call.attacker.undockEngageAtMs && !call.attacker.docked) {
        call.attacker.undockEngageAtMs = 0;
        engageHere(call, call.attacker.systemID, at);
      }
      // the wave time is the earliest moment; the wave goes only once every live wing has failed (owner answer 1-3)
      if (at >= call.nextWaveAtMs && !holding && allFailed(call)) {
        const index = call.waveIndex++;
        sendWave(call, index, at);
        call.nextWaveAtMs = waveDueAt(call.openedAtMs, call.waveIndex);
      }
    }
    sweepMarks(at);
  }

  function watchAttacker(call, at) {
    const a = call.attacker;
    if (call.kind === "npc") {
      if (!ops.npcAttackers(call, call.attackSystemID).length) endCall(call, "attacker-gone", at, false);
      return;
    }
    if (a.docked && at - a.docked.atMs >= plan.dockedEndMs) { endCall(call, a.docked.loggedOff ? "logged-off" : "docked-30min", at, true); return; }
    const session = ops.session(a.characterID);
    if (session && !a.docked) {
      if (!session.online) {
        // Logged off = treated as docked from the moment he left the system.
        a.docked = { stationID: 0, systemID: a.systemID, atMs: a.leftAtMs || at, loggedOff: true };
        line(call, call.firstVictim, "camp", { reason: "logged-off" });
        return;
      }
      if (session.inSpace && a.shipID && session.shipID && session.shipID !== a.shipID) { endCall(call, "destroyed", at, false); return; }
    }
    if (a.docked && a.docked.loggedOff && session && session.online) a.docked = null;
  }

  function sweepEnding(call, at) {
    for (const wing of wingsOf(call)) {
      if (!wing.ownerID || !ops.owned(wing.flightID, wing.ownerID)) { call.wings.delete(wing.flightID); wingIndex.delete(wing.flightID); }
    }
    if (!call.wings.size || at - call.endedAtMs >= plan.endedLingerMs) {
      for (const id of call.wings.keys()) wingIndex.delete(id);
      calls.delete(call.id);
    }
  }
  // The victim's evidence row ('aggression:<flightID>:<systemID>', filed by calls.report) is answered by the call, never by a second
  // per-victim response -- also when the world cap refused the call.
  function ownsRow(rowID) {
    const m = /^aggression:(.+):\d+$/.exec(String(rowID));
    const at = m ? reported.get(m[1]) : undefined;
    return at !== undefined && now() - at < plan.reportRowMs;
  }
  function sweepMarks(at) {
    if (at - marksSwept < 60_000) return;
    marksSwept = at;
    for (const [id, when] of reported) if (at - when >= plan.reportRowMs) reported.delete(id);
    for (const [factionID, own] of marks) {
      for (const [characterID, expires] of own) if (at >= expires) own.delete(characterID);
      if (!own.size) marks.delete(factionID);
    }
    for (const [key, when] of refusedAt) if (at - when > plan.refusedLogMs) refusedAt.delete(key);
  }

  // ── licence (H-admit) and inspection ─────────────────────────────────────────────────────────────────────────────────
  // A hull of a wing assigned to a LIVE call naming this player may lock and shoot him whatever his faction timer and whatever
  // the guard's own warFactionID. One Map lookup, then a Set lookup.
  function licence(flightID, characterID) {
    const id = wingIndex.get(String(flightID));
    if (!id) return false;
    const call = calls.get(id);
    return isLive(call) && call.members.has(Number(characterID));
  }
  // The live call that answers this victim (a read for the Monitor): { id, onStation, wings:[flightID] } or null.
  function callOfVictim(flightID) {
    const call = calls.get(victimCalls.get(String(flightID)));
    if (!isLive(call)) return null;
    const wings = liveWings(call);
    return { id: call.id, wings: wings.map(w => w.flightID), onStation: wings.some(w => { const where = ops.wingPos(w.flightID); return Boolean(where && where.arrived); }) };
  }
  const callOf = flightID => { const id = wingIndex.get(String(flightID)); return id ? calls.get(id) || null : null; };
  const ownerIDs = () => { const set = new Set(); for (const call of calls.values()) set.add(call.ownerID); return set; };

  function reset() {
    calls.clear(); byKey.clear(); wingIndex.clear(); byCharacter.clear(); liveByFaction.clear(); marks.clear();
    shipOwner.clear(); refusedAt.clear(); reported.clear(); victimCalls.clear(); liveTotal = 0;
    if (d.events) d.events.detach();
  }

  const api = {
    report, tick, licence, callOf, callOfVictim, ownsRow, ownerIDs, markedShips, meeting, reset,
    wingArrived, onEntered, onLeft, onDocked, onUndocked, onLanded,
    liveCallsAgainst: callsAgainst,
    isCallOwner: ownerID => String(ownerID || "").startsWith(PREFIX),
    call: id => calls.get(id) || null,
    inspect: () => ({ calls: calls.size, live: liveTotal, wings: wingIndex.size, characters: byCharacter.size, keys: byKey.size,
      marks: [...marks.values()].reduce((sum, m) => sum + m.size, 0), refused: refusedAt.size }),
    list: () => [...calls.values()],
  };
  return api;
}

module.exports = { createCallManager, PREFIX };
