"use strict";

// Help calls (design sec 3, owner Idea 5 + escalation Q1-Q3, 29 Oct 2026): ONE response per attack area.
//
//   report(args)      a victim of faction F was shot: join the live call of this attacker, else the live call of F for this AREA
//                     (C24, owner 19 Dec 2026: within huntJumps gates of the system that call was opened in, same side of the
//                     highsec line), else open one. Each attacker of a call keeps his own state (position, docked, sightings,
//                     waves): wave 0 leaves at once (today's reserve() rules, partial allowed); wave 1 at +2 min, then every
//                     5 min, each a class step heavier. A call shares <= 12 live wings and one of the faction's 5 slots; 24 in
//                     the world. A call with no whole first wave free takes no newcomer while a slot is free: he gets his own call.
//                     An attacker who is done leaves the call and his wings turn to the others; the last one ends it. A wing
//                     that may not or cannot reach the next one (divert refused, > huntJumps gates) is sent home at once.
//                     Quiet never ends a call by time (owner 27 Oct, #329). Only a newcomer a cap would refuse frees one: the
//                     call longest without contact in which EVERY attacker has had no shot, sighting or near wing for
//                     quietEndMs, none of its wings on the way or fighting; or, in a full call of his area, the longest
//                     such quiet attacker ('no-contact', marked).
//                     b20 (owner 04 Nov 2026, SPEC-help-call-near-wings): a wave sends only NEAR wings (callEngine), and a wave
//                     time is only the EARLIEST moment: the next wave goes when every live wing of the call has FAILED (left,
//                     dead, the attacker escaped it, lost / sent home on the way, down 25 % since it landed); never while a sent
//                     wing travels or fights. Per call wing (memory only, the Monitor reads list()): state travelling | landed |
//                     fighting | failed | cancelled, failReason left | dead | escaped | lost | down25 | sent-home, etaAtMs.
//   guards go to the ATTACKER(S), not the victim: each wing engages the moment it lands (wingArrived); an in-system attacker move
//   re-aims them on his landing event (landed). On a shared grid each wing goes at its OWN attacker first, and at another one
//   when his has died, docked, jumped or left (each attacker's wings are ordered under their own order owner); a wing that follows
//   its own through a gate drops that fight and waits out its weapons timer without a new one. He is hunted
//   through gates <= 5 jumps by sightings of any F pilot (entered). While he is docked 1-2 of his wings hold the undock and the
//   others a stargate each (docked / undocked); a wing beside another attacker fights him first and camps after. He leaves the
//   call when he is 5+ jumps away and unseen, docked 30 min, destroyed, logged off or quiet (then he stays marked for F 15 min,
//   not after 'destroyed').
//
// Everything here is memory only (nothing is written on a saved flight or actor). The engine side comes in through `d.ops`, so
// the rules run in unit tests against plain fakes; livingProtectionRuntime builds the real ops. OFF-GRID clock rule (31 Oct):
// every deadline in here reads d.now(), which the runtime binds to modApi.livingSimClock.simNow().
//
// Cost: report = one Map lookup by (faction, attacker), a new attacker also one pass over the live calls (<= 24); a wave = one reserve() over the faction's guard index; a sighting = one
// system-index lookup per attacker system change; one BFS per attacker; tick = O(live calls <= 24 x their attackers <= 16). Player events are O(1) when no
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
  // H4: one budget Map.get per member (a holder has one member unless a fleet joined); no lease anywhere = no get at all.
  // holder = one attacker of a call, or the call itself (all of its attackers).
  function smallRec(call, holder = call) {
    if (!budget || !budget.liveLeases()) return null;
    for (const member of holder.members) {
      const rec = budget.smallOf(member);
      if (rec && rec.faction === call.factionID) return rec;
    }
    return null;
  }
  // A wing sent after this attacker before the lease existed takes its slot the first time the SMALL cap is consulted (<= 12 wings).
  function adopt(call, foe, rec) {
    for (const wing of wingsFor(call, foe)) budget.take(rec, wing.flightID, "combat", generationOf(wing.flightID), wing.ownerID || call.ownerID);
  }
  const callsAgainst = (characterID, factionID) => callsOf(characterID).filter(c => c.factionID === factionID).length;

  const calls = new Map();         // callID -> call (live and ending)
  const byKey = new Map();         // callKey -> live call (one entry per attacker of the call)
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
  function line(call, flightID, event, extra = {}, foe = null) {
    let text = `[LivingCall] flight=${flightID || call.firstVictim} id=${call.id} faction=${call.factionID} attacker=${(foe || call).label} event=${event}`;
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== "") text += ` ${k}=${v}`;
    emit(text);
  }

  const isLive = call => call && call.state === "live";
  const wingsOf = call => [...call.wings.values()];
  const liveWings = call => wingsOf(call).filter(w => w.role !== "returning");
  // The call's attackers ('foes'). The first one still in the call is what the call itself shows (label, attacker, waves ...).
  const lead = call => call.foes.values().next().value;
  const LEAD_FIELDS = ["label", "fleetID", "attackerFlightID", "attackSystemID", "attackedLawful", "dist", "attackers", "strength",
    "attackerClass", "attackerEntityIDs", "attacker", "target", "sightings", "waveIndex", "nextWaveAtMs"];
  const holds = (call, foe) => isLive(call) && call.foes.get(foe.key) === foe;
  const foesOf = (call, characterID) => [...call.foes.values()].filter(foe => foe.members.has(Number(characterID)));
  const foeOfWing = (call, wing) => call.foes.get(wing.foe) || lead(call);
  const wingsFor = (call, foe) => liveWings(call).filter(w => w.foe === foe.key);
  // A wing covers an attacker when it was sent after him or is going to his system.
  const covers = (wing, foe) => wing.foe === foe.key || Number(wing.dest && wing.dest.systemID) === Number(foe.attacker.systemID);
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
    if (existing) return join(existing, existing.foes.get(label), args, characterID, victimFlightID, systemID, at);
    // ONE budget read for a new attacker (the owner tag, the preWing and wave 0 all use it). A player on a live SMALL lease keeps
    // a call of his own: the budget counts that call's wings.
    const leasedRec = characterID && budget && budget.liveLeases() ? budget.smallOf(characterID) : null;
    const smallRec0 = leasedRec && leasedRec.faction === factionID ? leasedRec : null;
    const who = { args, key, label, factionID, fleetID, characterID, flightID, victimFlightID, systemID, at };
    const kind = characterID ? "player" : "npc";
    const host = smallRec0 ? null : hostFor(factionID, kind, systemID, true);
    if (host) return merge(host, who);
    if (capped(factionID)) {
      // A cap would refuse him (C24): the nearest call of his area takes him even with no free wing, else a quiet attacker of
      // a full one makes room there, else a quiet call ends.
      const taken = smallRec0 ? null : hostFor(factionID, kind, systemID) || freeSeat(factionID, kind, systemID, at);
      if (taken) return merge(taken, who);
      endQuietCall(factionID, at);
    }
    return open(who, smallRec0);
  }

  // The same area (C24): within the hunt radius of the system the call was opened in, on the same side of the highsec line.
  const inArea = (call, factionID, kind, lawful, systemID) => isLive(call) && call.factionID === factionID && call.kind === kind &&
    call.areaLawful === lawful && !call.ownerID.endsWith(SMALL_TAG) && call.areaDist.has(systemID);

  // needWing: only a call with a whole first wave free for him (worn and far wings hold their places too).
  function hostFor(factionID, kind, systemID, needWing) {
    const lawful = ops.isLawful(systemID);
    let best = null, bestJumps = Infinity;
    for (const call of calls.values()) {
      if (!inArea(call, factionID, kind, lawful, systemID) || call.foes.size >= plan.maxMembers) continue;
      if (needWing && plan.maxWings - liveWings(call).length < plan.waveWings) continue;
      const jumps = call.areaDist.get(systemID);
      if (jumps < bestJumps) { best = call; bestJumps = jumps; }
    }
    return best;
  }

  // ── making room (C24): only for a newcomer a cap would refuse; a quiet attacker never ends by time alone ─────────────
  const factionFull = factionID => (liveByFaction.get(factionID) || 0) >= plan.perFactionCalls;
  const capped = factionID => liveTotal >= plan.worldCalls || factionFull(factionID);
  const quiet = (call, foe, at) => !foe.attacker.docked && !wingNear(call, foe) && at - foe.lastContactAtMs >= plan.quietEndMs;
  // An overdue wing is not 'near' but still on its way; a wing may still be fighting just after he left its system.
  const busy = wing => !hasFailed(wing) && (!wing.arrived || wing.state === "fighting");
  const lastContact = call => Math.max(...[...call.foes.values()].map(foe => foe.lastContactAtMs));

  // The 16-attacker cap: the longest quiet attacker of a full call of this area leaves it. Returns that call.
  function freeSeat(factionID, kind, systemID, at) {
    const lawful = ops.isLawful(systemID);
    let host = null, gone = null;
    for (const call of calls.values()) {
      if (!inArea(call, factionID, kind, lawful, systemID) || call.foes.size < plan.maxMembers) continue;
      for (const foe of call.foes.values()) {
        if (gone && foe.lastContactAtMs >= gone.lastContactAtMs) continue;
        if (quiet(call, foe, at) && !liveWings(call).some(w => busy(w) && covers(w, foe))) { host = call; gone = foe; }
      }
    }
    if (gone) dropFoe(host, gone, "no-contact", at, true);
    return host;
  }

  // A call cap: the call longest without contact ends, if all its attackers are quiet and no wing of it is out after them. A full
  // faction can only be helped by one of its own calls.
  function endQuietCall(factionID, at) {
    const own = factionFull(factionID);
    let gone = null;
    for (const call of calls.values()) {
      if (!isLive(call) || (own && call.factionID !== factionID)) continue;
      if (gone && lastContact(call) >= lastContact(gone)) continue;
      if ([...call.foes.values()].every(foe => quiet(call, foe, at)) && !liveWings(call).some(busy)) gone = call;
    }
    if (gone) endCall(gone, "no-contact", at, true);
  }

  function refuse(key, label, factionID, victimFlightID, reason, at) {
    const last = refusedAt.get(key);
    if (last !== undefined && at - last < plan.refusedLogMs) return;
    refusedAt.set(key, at);
    bound(refusedAt, 256);
    emit(`[LivingCall] flight=${victimFlightID} id=none faction=${factionID} attacker=${label} event=refused reason=${reason}`);
  }

  const shipKeyOf = args => String(args.attackerEntityID || args.attackerCharacterID || args.attackerFlightID || 0);

  // One attacker's own state inside a call.
  function newFoe({ args, label, fleetID, characterID, flightID, victimFlightID, systemID, at }) {
    const profile = ops.attackerProfile(args) || { strength: 0, cls: null };
    const session = characterID ? ops.session(characterID) : null;
    const attackedLawful = ops.isLawful(systemID);
    return {
      key: label, label, fleetID, attackerFlightID: flightID,
      members: new Set(characterID ? [characterID] : []),
      attackSystemID: systemID, attackedLawful,
      // The hunt radius: one walk of the gates, never into highsec when the attack was in low/null.
      dist: hunt(systemID, ops.neighbors, plan.huntJumps, other => attackedLawful || !ops.isLawful(other)),
      firstVictim: victimFlightID,
      attackers: new Map([[shipKeyOf(args), profile.strength || 0]]),
      strength: profile.strength || 0, attackerClass: profile.cls || null,
      attackerEntityIDs: new Set(args.attackerEntityID ? [Number(args.attackerEntityID)] : []),
      attacker: { characterID, shipID: Number(session && session.shipID) || 0, systemID, position: args.position || null,
        docked: null, leftAtMs: null, undockEngageAtMs: 0, movedAtMs: at },
      target: { systemID, viaGateID: 0 }, sightings: [],
      openedAtMs: at, lastContactAtMs: at, waveIndex: 0, nextWaveAtMs: at,
    };
  }

  function addVictim(call, victimFlightID, role) {
    if (call.victims.has(victimFlightID) || call.victims.size >= plan.maxVictims) return false;
    call.victims.set(victimFlightID, String(role || ""));
    victimCalls.set(victimFlightID, call.id);
    return true;
  }

  // A wing that is already fighting him (a patrol that met a marked attacker) is his first wing.
  function addPreWing(call, foe, preWing, rec, at) {
    const flightID = String(preWing.flightID);
    if (wingIndex.has(flightID)) return;
    if (rec && !budget.take(rec, flightID, "combat", generationOf(flightID), call.ownerID)) {
      line(call, foe.firstVictim, "wave", { wave: 0, reason: "small-cap" }, foe);
      return;
    }
    const systemID = foe.attackSystemID;
    call.wings.set(flightID, { flightID, ownerID: preWing.ownerID || call.ownerID, foe: foe.key,
      wave: 0, role: "hunt", dest: { systemID, anchorID: 0 }, arrived: true, arrivedSystem: systemID, landedAtMs: at,
      landedPower: powerOf(flightID), state: "fighting", failReason: null, etaAtMs: at });
    wingIndex.set(flightID, call.id);
  }

  function firstWave(call, foe, at, known) {
    sendWave(call, foe, 0, at, known);
    foe.waveIndex = 1;
    foe.nextWaveAtMs = waveDueAt(at, 1);
  }

  function open(who, smallRec0) {
    const { args, key, label, factionID, characterID, victimFlightID, systemID, at } = who;
    if (capped(factionID)) { refuse(key, label, factionID, victimFlightID, "cap", at); return { callID: null, refused: "cap" }; }
    const id = `call-${++sequence}`;
    const foe = newFoe(who);
    // The owner id of a call opened while its player holds a SMALL lease carries ':small:' (no new saved field): a restart retires it.
    const smallLeased = Boolean(smallRec0);
    const call = {
      id, factionID, kind: characterID ? "player" : "npc", ownerID: `${PREFIX}${epoch}:${id}${smallLeased ? SMALL_TAG : ""}`,
      foes: new Map([[foe.key, foe]]), members: new Set(foe.members),
      areaDist: foe.dist, areaLawful: foe.attackedLawful,
      victims: new Map(), firstVictim: victimFlightID,
      fighters: new Set(args.leaver ? [victimFlightID] : []),   // wings that left a fight under C1; they rejoin the first wave to land
      openedAtMs: at, lastReportAtMs: at,
      wings: new Map(), state: "live", endedAtMs: 0, endReason: "",
      orderIDs: new Set(),      // the order owners of the joined attackers' wings (the opener's is ownerID)
      failedWings: new Map(),   // the wings the call lost (gone from wings), with their failReason; <= maxWings, the Monitor's read
    };
    for (const field of LEAD_FIELDS) Object.defineProperty(call, field, { enumerable: true, get: () => lead(call)[field] });
    calls.set(id, call); byKey.set(key, call);
    foe.orderID = call.ownerID;
    addVictim(call, victimFlightID, args.victimRole);
    for (const member of call.members) indexCharacter(member, call);
    liveTotal++;
    liveByFaction.set(factionID, (liveByFaction.get(factionID) || 0) + 1);
    if (liveTotal === 1 && d.events) d.events.attach(api);
    line(call, victimFlightID, "open", { system: systemID, role: args.victimRole, source: args.source });
    if (args.preWing) addPreWing(call, foe, args.preWing, smallRec0, at);
    firstWave(call, foe, at, smallRec0);
    return { callID: id, opened: true };
  }

  // A further attacker in the area: no new slot. He gets his own first wave from this call, and the wings already on his grid go at him.
  function merge(call, who) {
    const { args, key, victimFlightID, systemID, at } = who;
    const foe = newFoe(who);
    call.lastReportAtMs = at;
    foe.orderID = `${call.ownerID}#${foe.key}`; call.orderIDs.add(foe.orderID);
    call.foes.set(foe.key, foe); byKey.set(key, call);
    for (const member of foe.members) { call.members.add(member); indexCharacter(member, call); }
    if (args.leaver && call.fighters.size < plan.maxVictims) call.fighters.add(victimFlightID);
    addVictim(call, victimFlightID, args.victimRole);
    line(call, victimFlightID, "merge", { system: systemID, role: args.victimRole, source: args.source }, foe);
    if (args.preWing) addPreWing(call, foe, args.preWing, null, at);
    firstWave(call, foe, at);
    engageHere(call, systemID, at);
    return { callID: call.id, joined: true, merged: true };
  }

  function join(call, foe, args, characterID, victimFlightID, systemID, at) {
    call.lastReportAtMs = at;
    foe.lastContactAtMs = at;
    if (characterID && !foe.members.has(characterID) && foe.members.size < plan.maxMembers) {
      foe.members.add(characterID); call.members.add(characterID); indexCharacter(characterID, call);
    }
    if (args.leaver && call.fighters.size < plan.maxVictims) call.fighters.add(victimFlightID);
    if (addVictim(call, victimFlightID, args.victimRole)) line(call, victimFlightID, "join", { system: systemID, role: args.victimRole }, foe);
    // Only a NEW attacking ship is measured (a hull lookup); the hundredth hit of the same one costs a Map lookup.
    const shipKey = shipKeyOf(args);
    if (!foe.attackers.has(shipKey) && foe.attackers.size < plan.maxMembers) {
      const profile = ops.attackerProfile(args);
      if (profile) {
        foe.attackers.set(shipKey, profile.strength || 0);
        foe.strength = [...foe.attackers.values()].reduce((sum, v) => sum + v, 0);
        foe.attackerClass = ops.highestClass([foe.attackerClass, profile.cls]);
      }
    }
    if (args.attackerEntityID && foe.attackerEntityIDs.size < 64) foe.attackerEntityIDs.add(Number(args.attackerEntityID));
    // A shot in another system: he is there now.
    if (characterID && systemID !== foe.attacker.systemID) {
      moveAttacker(foe, systemID, at); foe.attacker.docked = null; foe.attacker.position = args.position || null;
      noteSighting(call, foe, systemID, 0, at, "hit");
    } else if (args.position) foe.attacker.position = args.position;
    return { callID: call.id, joined: true };
  }

  function indexCharacter(characterID, call) {
    let set = byCharacter.get(characterID);
    if (!set) byCharacter.set(characterID, set = new Set());
    set.add(call.id);
  }
  function unindexCharacter(member, call) {
    const set = byCharacter.get(member);
    if (set) { set.delete(call.id); if (!set.size) byCharacter.delete(member); }
  }
  function unindexKey(call, foe) {
    const key = callKey(call.factionID, foe.key);
    if (byKey.get(key) === call) byKey.delete(key);
  }
  function unindexCall(call) {
    for (const member of call.members) unindexCharacter(member, call);
    for (const foe of call.foes.values()) unindexKey(call, foe);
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
  function destinationFor(foe) {
    const a = foe.attacker;
    if (a.docked && a.docked.stationID) return { systemID: a.docked.systemID, anchorID: a.docked.stationID };
    const systemID = foe.target.systemID;
    const anchorID = foe.target.viaGateID ||
      ops.anchorNear(systemID, systemID === a.systemID ? a.position : null) || 0;
    return anchorID ? { systemID, anchorID } : null;
  }

  // ── waves ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function sendWave(call, foe, index, at, known) {
    const live = liveWings(call).length;
    let limit = Math.min(plan.waveWings, plan.maxWings - live);
    const small = known !== undefined ? known : smallRec(call, foe);
    if (small) { adopt(call, foe, small); limit = Math.min(limit, budget.free(small).combat); }
    if (limit <= 0) { line(call, foe.firstVictim, "wave", { wave: index, reason: "cap" }, foe); return []; }
    const destination = destinationFor(foe);
    if (!destination) { line(call, foe.firstVictim, "wave", { wave: index, reason: "no-destination" }, foe); return []; }
    const request = {
      call, victimFlightID: foe.firstVictim, destination, reach: { systemID: foe.attackSystemID },
      ownerID: call.ownerID, wave: index, limit, at, ...(small ? { smallFree: limit } : {}),
      required: index === 0 ? Math.max(1, foe.strength * 1.25) : Number.MAX_SAFE_INTEGER,
      attackerClass: foe.attackerClass, strength: foe.strength,
      stepRank: index === 0 ? null : waveRank(foe.attackerClass ? foe.attackerClass.effective : 0, index),
    };
    let picked = ops.pickWings(request) || [];
    if (small) picked = picked.filter(flightID => budget.take(small, flightID, "combat", generationOf(flightID), call.ownerID));
    for (const flightID of picked) {
      const etaAtMs = request.etaAtMs && request.etaAtMs.has(flightID) ? request.etaAtMs.get(flightID) : null;
      call.wings.set(flightID, { flightID, ownerID: call.ownerID, foe: foe.key, wave: index, role: "hunt", dest: destination,
        arrived: false, state: "travelling", failReason: null, etaAtMs, pickedAtMs: at });
      wingIndex.set(flightID, call.id);
      line(call, flightID, "wave", { wave: index, to: `${destination.systemID}/${destination.anchorID}`, ship: ops.hullOf(flightID),
        eta: etaAtMs !== null ? Math.ceil((etaAtMs - at) / 1000) : undefined }, foe);
    }
    // no near wing at all (none within 5 jumps / 15 min): one line per wave time, the next wave time still applies
    if (!picked.length) line(call, foe.firstVictim, "wave", { wave: index, reason: request.near === 0 ? "no-near-wing" : "no-wing" }, foe);
    else if (foe.attacker.docked) campDock(call, foe, at);
    return picked;
  }

  // ── sightings and the hunt ───────────────────────────────────────────────────────────────────────────────────────────
  const distanceOf = (foe, systemID) => foe.dist.get(Number(systemID));

  function noteSighting(call, foe, systemID, viaGateID, at, reason) {
    if (distanceOf(foe, systemID) === undefined) return false;
    foe.sightings.push({ systemID, atMs: at, viaGateID: viaGateID || 0 });
    while (foe.sightings.length > plan.sightingRing) foe.sightings.shift();
    foe.target = { systemID, viaGateID: viaGateID || 0 };
    foe.lastContactAtMs = at;
    line(call, foe.firstVictim, "sighting", { system: systemID, via: viaGateID || undefined, reason }, foe);
    retarget(call, foe, at, "sighting");
    return true;
  }

  // Send every wing hunting him after the attacker's latest known place. A wing that fired follows through a gate only after its
  // 60 s weapons timer; the others go at once. Every path is checked by the guard-reach rule (eligibleRoute).
  function retarget(call, foe, at, reason, only) {
    if (foe.attacker.docked) return;          // a docked attacker is camped, not hunted (campDock)
    const destination = destinationFor(foe);
    if (!destination) return;
    for (const wing of wingsFor(call, foe)) {
      if (only && !only(wing)) continue;
      wing.role = "hunt";
      go(call, wing, destination, at, reason);
    }
  }

  const outOfReach = (wing, where, systemID) => where.systemID !== systemID && !(ops.jumpsTo(wing.flightID, systemID) <= plan.huntJumps);

  // The first of these attackers who is in space in the system this arrived wing is in.
  const besideOn = (foes, where) => where && where.arrived
    ? foes.find(f => !f.attacker.docked && f.attacker.systemID === where.systemID) : undefined;

  // A wing turned over from an attacker who left ('turned') goes home at once when it may not or cannot reach the next one:
  // more than huntJumps gates from him, or the divert is refused. After a weapons-timer wait it gets the same test.
  function go(call, wing, destination, at, reason) {
    const where = wing.turned ? ops.wingPos(wing.flightID) : null;
    if (where && outOfReach(wing, where, destination.systemID)) { giveUp(call, wing, where, at); return; }
    const refused = !redirectWing(call, wing, destination, at, reason);
    if (where && refused && where.systemID !== destination.systemID) { giveUp(call, wing, where, at); return; }
    if (!wing.followAtMs) wing.turned = false;
  }

  // It cannot reach him: it goes home, unless another attacker has come onto its grid meanwhile.
  function giveUp(call, wing, where, at) {
    const beside = besideOn([...call.foes.values()], where);
    if (!beside) { sendHome(call, wing, at); return; }
    wing.foe = beside.key; wing.turned = false; wing.followAtMs = 0;
    call.rearmDue = true;
  }

  // A wing leaves the call and frees its place in the 12; the Monitor keeps it among the failed ones.
  function dropWing(call, wing) {
    const rec = budget && budget.liveLeases() ? smallRec(call) : null;
    if (rec) budget.spend(rec, wing.flightID);
    call.failedWings.delete(wing.flightID); call.failedWings.set(wing.flightID, wing);
    bound(call.failedWings, plan.maxWings);
    call.wings.delete(wing.flightID); wingIndex.delete(wing.flightID);
  }

  // Its orders go with it, so the journey home flies; the others of that order owner are ordered again (rearm).
  function sendHome(call, wing, at) {
    if (wing.ownerID) ops.returnHome(wing.flightID, wing.ownerID, at);
    if (wing.orderID) { ops.clearOrders({ id: call.id, ownerID: wing.orderID, members: call.members }); call.rearmDue = true; }
    markFailed(call, wing, "sent-home");
    dropWing(call, wing);
  }

  function sameDest(a, b) { return a && b && Number(a.systemID) === Number(b.systemID) && Number(a.anchorID) === Number(b.anchorID); }

  function redirectWing(call, wing, destination, at, reason) {
    if (sameDest(wing.dest, destination)) return true;
    const where = ops.wingPos(wing.flightID);
    if (!where) return true;
    // A hunt in the system the wing is already in: it follows him on grid (landed), not through a journey. A camp spot is a
    // place of its own, so that one is always flown.
    if (reason !== "dock-camp" && where.systemID === destination.systemID && where.arrived && wing.dest && wing.dest.systemID === destination.systemID) {
      wing.dest = destination; return true;
    }
    const wait = where.systemID !== destination.systemID ? ops.weaponsTimerLeftMs(wing.flightID) : 0;
    if (wait > 0) {
      wing.followAtMs = at + wait;
      dropFight(call, wing, where.systemID);
      line(call, wing.flightID, "hunt", { reason: "timer-wait", wait: Math.ceil(wait / 1000) });
      return true;
    }
    wing.followAtMs = 0;
    if (!ops.routeOk(wing.flightID, foeOfWing(call, wing).firstVictim, destination)) {
      line(call, wing.flightID, "hunt", { reason: "route-refused", to: `${destination.systemID}/${destination.anchorID}` });
      return false;
    }
    if (!ops.redirect(wing.flightID, wing.ownerID, destination, at)) {
      line(call, wing.flightID, "hunt", { reason: "redirect-failed", to: `${destination.systemID}/${destination.anchorID}` });
      return false;
    }
    dropFight(call, wing, where.systemID);
    wing.dest = destination; wing.arrived = false;
    if (!hasFailed(wing)) setState(wing, "travelling");
    line(call, wing.flightID, "hunt", { to: `${destination.systemID}/${destination.anchorID}`, reason });
    return true;
  }

  // Its own attacker is in space in another system and it can fly there (a rejoined fighter cannot; a turned wing's attacker left).
  const follows = (call, wing, systemID) => {
    const a = foeOfWing(call, wing).attacker;
    return Boolean(wing.ownerID) && !wing.turned && !a.docked && a.systemID !== systemID;
  };
  // Such a wing drops the fight it holds with another attacker: each shot would renew its weapons timer, and it would never leave.
  function dropFight(call, wing, systemID) {
    if (!wing.orderID || call.foes.size < 2 || !follows(call, wing, systemID)) return;
    ops.clearOrders({ id: call.id, ownerID: wing.orderID, members: call.members });
    wing.orderID = null;
    call.rearmDue = true;   // the others of that order owner are ordered again
  }

  // ── player events (BASE) ─────────────────────────────────────────────────────────────────────────────────────────────
  function endedOnCapsule(call, foe, shipID, groupID, at) {
    const a = foe.attacker;
    if (a.docked || !a.shipID || !shipID || Number(shipID) === Number(a.shipID) || Number(groupID) !== 29) return false;
    dropFoe(call, foe, "destroyed", at, false);
    return true;
  }

  // His event reaches every attacker entry that names him, in every live call that does.
  function eachFoe(characterID, fn) {
    const list = callsOf(characterID);
    if (!list.length) return;
    const at = now();
    for (const call of list) for (const foe of foesOf(call, characterID)) if (holds(call, foe)) fn(call, foe, at);
  }

  function onEntered(characterID, shipID, systemID, fromGateID, groupID) {
    eachFoe(characterID, (call, foe, at) => {
      if (endedOnCapsule(call, foe, shipID, groupID, at)) return;
      const a = foe.attacker;
      if (shipID) a.shipID = shipID;
      moveAttacker(foe, systemID, at); a.leftAtMs = null; a.position = null;
      if (a.docked) clearDocked(call, foe, at, "undock");
      const dist = distanceOf(foe, systemID);
      const seen = ops.pilotsOfFaction(systemID, call.factionID) > 0;
      if (dist !== undefined && seen) noteSighting(call, foe, systemID, fromGateID, at, fromGateID ? "gate" : "undock");
      if ((dist === undefined || dist >= plan.huntJumps) && !seen) dropFoe(call, foe, "escaped", at, true);
      if (holds(call, foe)) rearm(call, at, foe);
    });
  }

  function onLeft(characterID) {
    eachFoe(characterID, (call, foe, at) => { foe.attacker.leftAtMs = at; });
  }

  function onDocked(characterID, stationID, systemID) {
    eachFoe(characterID, (call, foe, at) => {
      const a = foe.attacker;
      a.leftAtMs = null; moveAttacker(foe, Number(systemID) || 0, at);
      a.docked = { stationID: Number(stationID) || 0, systemID: Number(systemID) || 0, atMs: at };
      line(call, foe.firstVictim, "camp", { reason: "docked", station: stationID, system: systemID }, foe);
      campDock(call, foe, at);
      rearm(call, at);
    });
  }

  function clearDocked(call, foe, at, reason) {
    const a = foe.attacker;
    if (!a.docked) return;
    const wasLoggedOff = a.docked.loggedOff === true;
    a.docked = null;
    // His undock protection ends first; the wings that hold the undock then engage.
    a.undockEngageAtMs = wasLoggedOff ? at : at + plan.undockProtectionMs;
    line(call, foe.firstVictim, "camp", { reason }, foe);
  }

  function onUndocked(characterID, shipID, systemID, groupID) {
    eachFoe(characterID, (call, foe, at) => {
      if (endedOnCapsule(call, foe, shipID, groupID, at)) return;
      if (shipID) foe.attacker.shipID = shipID;
      moveAttacker(foe, systemID, at); foe.attacker.leftAtMs = null;
      if (foe.attacker.docked) clearDocked(call, foe, at, "undock");
    });
  }

  function onLanded(characterID, systemID) {
    eachFoe(characterID, (call, foe, at) => {
      moveAttacker(foe, systemID, at);
      if (foe.attacker.docked || at < foe.attacker.undockEngageAtMs) return;
      engageHere(call, systemID, at);
    });
  }

  // ── engaging ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  // Not docked and his undock protection is over.
  const isOpen = (foe, at) => !foe.attacker.docked && at >= foe.attacker.undockEngageAtMs;

  // The attacker ships on this grid: every open attacker of the call, those of `own` (the wing's attacker) first.
  function targetsIn(call, systemID, at, own) {
    const all = [...call.foes.values()];
    const order = [own, ...all.filter(f => f !== own)];
    if (call.kind !== "player") {
      return ops.npcAttackers({ id: call.id, attackerEntityIDs: new Set(order.flatMap(f => [...f.attackerEntityIDs])) }, systemID);
    }
    const open = order.filter(f => isOpen(f, at));
    return ops.attackerShips(all.length === 1 && open.length === 1 ? call
      : { id: call.id, attacker: call.attacker, members: new Set(open.flatMap(f => [...f.members])) }, systemID);
  }

  // The engine's engage() stands down EVERY order of its owner when the hulls it was handed are all warping, so each attacker's
  // wings are ordered under their own owner (the opener's is the call's).
  const orderCall = (call, foe) => foe.orderID === call.ownerID ? call : { id: call.id, ownerID: foe.orderID, members: call.members };

  // Every arrived, materialised wing of the call in this system goes at the attackers' ship(s) in it.
  function engageHere(call, systemID, at, only) {
    const here = [];
    for (const wing of liveWings(call)) {
      if (only && wing !== only) continue;
      const where = ops.wingPos(wing.flightID);
      // (one waiting out its weapons timer to follow its own attacker takes no new fight here)
      if (where && where.systemID === systemID && where.materialized && where.arrived &&
        !(wing.followAtMs && follows(call, wing, systemID))) here.push(wing);
    }
    if (!here.length) return false;
    const groups = new Map();   // attacker -> his wings here
    for (const wing of here) {
      const foe = foeOfWing(call, wing);
      if (!groups.has(foe)) groups.set(foe, []);
      groups.get(foe).push(wing);
    }
    for (const [foe, wings] of groups) {
      const targets = targetsIn(call, systemID, at, foe);
      if (!targets.length) return false;   // the same ships for every group, only their order differs
      ops.engage(orderCall(call, foe), wings.map(w => w.flightID), targets, at);
      for (const wing of wings) {
        wing.orderID = foe.orderID;
        if (!hasFailed(wing)) setState(wing, "fighting");
        if (wing.engagedSystem === systemID && at - (wing.engagedAt || 0) < 60_000) continue;
        wing.engagedSystem = systemID; wing.engagedAt = at;
        line(call, wing.flightID, "engage", { wave: wing.wave, ship: ops.hullOf(wing.flightID), target: targets[0] }, foe);
      }
    }
    return true;
  }

  // Somebody left a grid or the call: a held wing goes to its camp, and every wing beside an open attacker is ordered again.
  // `moved` has just entered a system: he is engaged when he has landed.
  function rearm(call, at, moved) {
    if (!isLive(call)) return;
    call.rearmDue = false;
    for (const foe of call.foes.values()) {
      if (foe.attacker.docked && wingsFor(call, foe).some(w => w.held && !besideOther(call, w, foe))) campDock(call, foe, at);
    }
    const systems = new Set([...call.foes.values()].filter(f => f !== moved && isOpen(f, at)).map(f => f.attacker.systemID));
    for (const systemID of systems) engageHere(call, systemID, at);
  }

  // Another attacker, in space in the system this arrived wing is in.
  function besideOther(call, wing, foe) {
    if (call.foes.size < 2) return false;
    return Boolean(besideOn([...call.foes.values()].filter(other => other !== foe), ops.wingPos(wing.flightID)));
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
      line(call, wing.flightID, "arrive", { wave: wing.wave, system: where.systemID, ship: ops.hullOf(wing.flightID) }, foeOfWing(call, wing));
    }
    const here = [...call.foes.values()].some(({ attacker: a }) =>
      !a.docked && a.systemID === where.systemID && at >= a.undockEngageAtMs);
    if (!here || !engageHere(call, where.systemID, at, wing)) return;
    rejoinLeavers(call, where.systemID, at, foeOfWing(call, wing));
  }

  // The fighters that left a fight under C1 and are still on this grid fight again beside the first wave that lands, under the call's
  // licence (they join its wings; nothing else about them changes).
  function rejoinLeavers(call, systemID, at, foe) {
    if (!call.fighters.size) return;
    const targets = targetsIn(call, systemID, at, foe);
    if (!targets.length) return;
    const small = smallRec(call, foe);
    if (small) adopt(call, foe, small);
    for (const flightID of [...call.fighters]) {
      const where = ops.wingPos(flightID);
      if (!where || where.systemID !== systemID || !where.materialized) continue;
      call.fighters.delete(flightID);
      // SMALL: only the same hull of the same sortie (its own slot), or a free slot; a recovered hull (new generation) is not admitted.
      if (small && !budget.rejoin(small, flightID, generationOf(flightID)) && !budget.take(small, flightID, "combat", generationOf(flightID), null)) continue;
      if (call.wings.has(flightID) || !ops.rejoin(orderCall(call, foe), flightID, targets, at)) continue;
      call.wings.set(flightID, { flightID, ownerID: null, orderID: foe.orderID, foe: foe.key, wave: 0, role: "rejoined", dest: null, arrived: true, engagedSystem: systemID, engagedAt: at,
        arrivedSystem: systemID, landedAtMs: at, landedPower: powerOf(flightID), state: "fighting", failReason: null, etaAtMs: at });
      wingIndex.set(flightID, call.id);
      line(call, flightID, "engage", { reason: "rejoin", ship: ops.hullOf(flightID) });
    }
  }

  // ── a docked attacker: camp the undock and the gates ────────────────────────────────────────────────────────────────
  function campDock(call, foe, at) {
    const dock = foe.attacker.docked;
    if (!dock || !dock.stationID) return;
    // A wing beside another attacker fights him first; rearm sends it here when he is gone.
    const wings = wingsFor(call, foe).filter(w => !(w.held = besideOther(call, w, foe)))
      .map(w => ({ w, jumps: ops.jumpsTo(w.flightID, dock.systemID) }))
      .filter(row => Number.isFinite(row.jumps)).sort((x, y) => x.jumps - y.jumps);
    const undock = wings.slice(0, plan.undockCampWings), rest = wings.slice(plan.undockCampWings);
    const gates = ops.gates(dock.systemID, dock.stationID);
    for (const { w } of undock) {
      w.role = "undock-camp";
      go(call, w, { systemID: dock.systemID, anchorID: dock.stationID }, at, "dock-camp");
      if (call.wings.has(w.flightID)) line(call, w.flightID, "camp", { reason: "undock", station: dock.stationID, system: dock.systemID });
    }
    rest.forEach(({ w }, index) => {
      const gateID = gates[index];
      if (!gateID) {             // more wings than gates: the rest hold where they are
        const where = w.turned ? ops.wingPos(w.flightID) : null;
        if (where && where.systemID !== dock.systemID) sendHome(call, w, at);
        return;
      }
      w.role = "gate-camp";
      go(call, w, { systemID: dock.systemID, anchorID: gateID }, at, "dock-camp");
      if (call.wings.has(w.flightID)) line(call, w.flightID, "camp", { reason: "gate", gate: gateID, system: dock.systemID });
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
    for (const ownerID of call.orderIDs) ops.clearOrders({ id: call.id, ownerID, members: call.members });
    // #378: his ship is gone (only his pod is left, which LU never shoots): the wings stop fighting him now, not when the 60 s
    // aggression grace of his last hit runs out, so their journey home flies at once (after the orders are cleared above).
    if (reason === "destroyed" && typeof ops.releaseWing === "function") for (const wing of wings) ops.releaseWing(call, wing.flightID, at);
    if (mark) for (const member of call.members) setMark(call.factionID, member, at + plan.markMs);
    unindexCall(call);
    settleBudget(call, call.members, wings, at);
  }

  // Item 4: its wings' SMALL slots are spent; the hunt's END is re-checked for these members only (H2).
  function settleBudget(call, members, wings, at) {
    if (budget && budget.liveLeases()) for (const member of members) {
      const rec = budget.get(member);
      if (!rec || !rec.lease || rec.faction !== call.factionID) continue;
      if (rec.mode === "small") for (const wing of wings) budget.spend(rec, wing.flightID);
      if (rec.coordEnded) budget.tryEnd(member, callsAgainst(member, call.factionID), at);
    }
  }

  // One attacker of the call is done (escaped, docked, destroyed, quiet ...). The last one ends the call; else the call goes on for
  // the others and his wings turn to the one in contact last (an undocked one first).
  function dropFoe(call, foe, reason, at, mark) {
    if (!holds(call, foe)) return;
    if (call.foes.size === 1) { endCall(call, reason, at, mark); return; }
    line(call, foe.firstVictim, "left", { reason }, foe);
    const wings = wingsFor(call, foe);
    call.foes.delete(foe.key);
    unindexKey(call, foe);
    const kept = new Set([...call.foes.values()].flatMap(f => [...f.members]));
    for (const member of foe.members) {
      if (mark) setMark(call.factionID, member, at + plan.markMs);
      if (!kept.has(member)) { call.members.delete(member); unindexCharacter(member, call); }
    }
    // #378: his ship is gone: a wing on his pod lets go (one still fighting another attacker is kept, ops.releaseWing).
    if (reason === "destroyed" && typeof ops.releaseWing === "function") {
      for (const wing of liveWings(call)) ops.releaseWing({ id: call.id, members: foe.members }, wing.flightID, at);
    }
    settleBudget(call, foe.members, wings, at);
    const others = [...call.foes.values()].sort((x, y) =>
      Number(Boolean(x.attacker.docked)) - Number(Boolean(y.attacker.docked)) || y.lastContactAtMs - x.lastContactAtMs);
    const turnedTo = new Set();
    for (const wing of wings) {
      const where = ops.wingPos(wing.flightID);
      // an attacker on the wing's own grid first: it stays and fights him
      const beside = besideOn(others, where);
      const next = beside || others[0];
      wing.foe = next.key; wing.followAtMs = 0; wing.role = "hunt"; wing.turned = false; wing.held = false;
      if (beside) continue;
      wing.turned = true;
      const dock = next.attacker.docked;
      if (where && outOfReach(wing, where, dock ? dock.systemID : next.target.systemID)) sendHome(call, wing, at);
      else turnedTo.add(next);
    }
    for (const next of turnedTo) {
      if (next.attacker.docked) campDock(call, next, at); else retarget(call, next, at, "reassign", w => w.turned);
    }
    rearm(call, at);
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
    line(call, wing.flightID, "failed", { wave: wing.wave, reason }, foeOfWing(call, wing));
  }
  function moveAttacker(foe, systemID, at) {
    const a = foe.attacker;
    if (Number(systemID) !== Number(a.systemID)) a.movedAtMs = at;
    a.systemID = systemID;
  }

  // O(1) per wing, every tick (<= 12): a wing whose journey was sent home has failed (sent-home / left); a landed wing whose
  // attacker left its system and was not re-found within 2 min has failed (escaped). A wing still travelling at 3x its pick ETA is
  // logged once (no state change; a stuck wing is a movement defect).
  function checkWings(call, at) {
    for (const wing of liveWings(call)) {
      if (hasFailed(wing)) continue;
      const where = wing.ownerID ? ops.wingPos(wing.flightID) : null;
      if (where && (where.status === "returning" || where.status === "returned")) {
        markFailed(call, wing, wing.arrived ? "left" : "sent-home"); continue;
      }
      if (!wing.arrived) {
        if (wing.etaAtMs > wing.pickedAtMs && !wing.overdueLogged && at - wing.pickedAtMs > OVERDUE_ETA * (wing.etaAtMs - wing.pickedAtMs)) {
          wing.overdueLogged = true;
          line(call, wing.flightID, "overdue", { wave: wing.wave, eta: Math.ceil((wing.etaAtMs - wing.pickedAtMs) / 1000) }, foeOfWing(call, wing));
        }
        continue;
      }
      const a = foeOfWing(call, wing).attacker;
      if (!a.docked && wing.arrivedSystem && Number(a.systemID) !== Number(wing.arrivedSystem) &&
        at - Math.max(a.movedAtMs || 0, wing.landedAtMs || 0) >= ESCAPED_MS) { markFailed(call, wing, "escaped"); continue; }
      if (wing.state === "failed") setState(wing, "landed");   // he came back to it
    }
  }
  // A wing on its way to him holds his next wave.
  const onItsWay = (call, foe) => liveWings(call).some(w => !hasFailed(w) && !w.arrived && covers(w, foe));
  // A wing near him: landed in his system, or on its way to him (not an overdue one); a failed wing is not.
  const wingNear = (call, foe) => liveWings(call).some(w => w.state !== "failed" &&
    (w.arrived ? Number(w.arrivedSystem) === Number(foe.attacker.systemID) : covers(w, foe) && !w.overdueLogged));
  // Only when no wing is on its way and the wave is due: one own-power read per landed wing (<= 12; the F1c share). Dead (power 0)
  // or down 25 % since landing = failed. True when every live wing on him has failed (or he has none).
  function allFailed(call, foe) {
    let alive = false;
    for (const wing of liveWings(call)) {
      if (wing.state === "failed" || !covers(wing, foe)) continue;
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
      for (const foe of [...call.foes.values()]) if (holds(call, foe)) watchAttacker(call, foe, at);
      if (!isLive(call)) continue;
      // a wing that is gone (destroyed, or its journey ended) no longer counts against the 12; it has failed (the Monitor keeps it)
      for (const wing of wingsOf(call)) {
        if (wing.ownerID && wing.role !== "returning" && !ops.owned(wing.flightID, wing.ownerID)) {
          markFailed(call, wing, wing.arrived ? (ops.wingPos(wing.flightID) ? "left" : "dead") : "lost");
          dropWing(call, wing);
        }
      }
      checkWings(call, at);
      // wings waiting out their weapons timer follow now
      for (const foe of [...call.foes.values()]) {
        let followed = false;
        for (const wing of wingsFor(call, foe)) {
          if (wing.followAtMs && at >= wing.followAtMs) { wing.followAtMs = 0; followed = true; }
        }
        if (!followed) continue;
        if (call.foes.size > 1) call.rearmDue = true;   // one that still cannot follow fights the others again
        // (a camp wing turned over from a leaver flies now; one of his own keeps its place, as before)
        if (!foe.attacker.docked) retarget(call, foe, at, "timer");
        else if (wingsFor(call, foe).some(w => w.turned)) campDock(call, foe, at);
      }
      if (call.rearmDue) rearm(call, at);
      // his undock protection ended: the wings in his system go at him
      for (const foe of call.foes.values()) {
        const a = foe.attacker;
        if (a.undockEngageAtMs && at >= a.undockEngageAtMs && !a.docked) {
          a.undockEngageAtMs = 0;
          engageHere(call, a.systemID, at);
        }
      }
      // contact for the making-room rule: a docked attacker or one with a wing near him is not quiet
      for (const foe of call.foes.values()) if (foe.attacker.docked || wingNear(call, foe)) foe.lastContactAtMs = at;
      // the wave time is the earliest moment; the wave goes only once every live wing on him has failed (owner answer 1-3)
      for (const foe of call.foes.values()) {
        if (at >= foe.nextWaveAtMs && !onItsWay(call, foe) && allFailed(call, foe)) {
          const index = foe.waveIndex++;
          sendWave(call, foe, index, at);
          foe.nextWaveAtMs = waveDueAt(foe.openedAtMs, foe.waveIndex);
        }
      }
    }
    sweepMarks(at);
  }

  function watchAttacker(call, foe, at) {
    const a = foe.attacker;
    if (call.kind === "npc") {
      if (!ops.npcAttackers({ id: call.id, attackerEntityIDs: foe.attackerEntityIDs }, foe.attackSystemID).length) {
        dropFoe(call, foe, "attacker-gone", at, false);
      }
      return;
    }
    if (a.docked && at - a.docked.atMs >= plan.dockedEndMs) { dropFoe(call, foe, a.docked.loggedOff ? "logged-off" : "docked-30min", at, true); return; }
    const session = ops.session(a.characterID);
    if (session && !a.docked) {
      if (!session.online) {
        // Logged off = treated as docked from the moment he left the system.
        a.docked = { stationID: 0, systemID: a.systemID, atMs: a.leftAtMs || at, loggedOff: true };
        line(call, foe.firstVictim, "camp", { reason: "logged-off" }, foe);
        rearm(call, at);
        return;
      }
      if (session.inSpace && a.shipID && session.shipID && session.shipID !== a.shipID) { dropFoe(call, foe, "destroyed", at, false); return; }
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
