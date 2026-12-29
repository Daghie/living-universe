"use strict";

// Executable policy declarations. The adjacent audit is historical evidence,
// retained verbatim from the gateway; its old "kept plumbed" and "BFF-only"
// decisions are superseded by these declarations. See docs/WEB-CALL-POLICY.md.
// Every pair declares dispatch paths and session scope explicitly.
// A blocked declaration is retained for auditability, never authorization.

// `confirmation` is derived rather than declared, because it never carried any
// information: it was stored on all 717 entries and was `true` on exactly the
// mutations, which is what the entry's own `kind` already says. Stored, it was a
// column that could disagree with `kind` — and the 22 blocked mutations carried a
// `confirmation: true` no dispatch could ever reach. Declaring one is now an error
// rather than a redundancy, so the two can no longer drift apart.
//
// `paths` is frozen here too, so an entry cannot declare a mutable array by
// forgetting to wrap it.
function declare(policy) {
  if ("confirmation" in policy) {
    throw new Error(
      `Web-call policy ${policy.service}.${policy.method} declares confirmation; it is derived from kind.`,
    );
  }
  return Object.freeze({
    ...policy,
    paths: Object.freeze(policy.paths),
    confirmation: policy.kind === "mutation",
  });
}

// Deny-by-default allowlist for the browser-backed `callMethod` bridge path.
// Each entry is an explicit (service, method) pair — never a whole service:
// service-granular entries would expose destructive siblings (e.g. whitelisting
// all of charUnboundMgr would expose Handle_DeleteCharacter). The list is scope
// control for the web-client bridge, not a security measure; later web-client
// goals extend it pair-by-pair as pages migrate to retail calls.
const WEB_CALL_POLICIES = Object.freeze([
  declare({ service: "charUnboundMgr", method: "GetCharacterSelectionData", kind: "read", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "SelectCharacterID", kind: "selection", scope: "account", paths: ["select"] }),
  declare({ service: "map", method: "GetStationInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "config", method: "GetOldStationData", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "station", method: "GetGuests", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "stationSvc", method: "GetStationItemBits", kind: "read", scope: "character", paths: ["call"] }),
  // R3 station inventory + ship operations (bound-object two-step). Binds mint a
  // bound handle; the methods dispatch on that handle. Deny-by-default still
  // governs every pair — a bound-method call whose (service, method) is not
  // listed here is refused before dispatch, exactly like a top-level call.
  // invbroker: the retail two-step inventory surface (Step 5/6 of the courier
  // inventory). GetInventory/GetInventoryFromId/MachoBindObject are the binds
  // (they return a bound inventory object); List/Add/MultiMerge/StackAll/
  // GetCapacity dispatch on that bound object.
  declare({ service: "invbroker", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "invbroker", method: "GetInventory", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "invbroker", method: "GetInventoryFromId", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "invbroker", method: "List", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "Add", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "MultiMerge", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "StackAll", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "GetCapacity", kind: "read", scope: "character", paths: ["call","bound"] }),
  // EveJS 261018.1 added this pair to the gateway allowlist: customs office <-> launchpad transfer.
  declare({ service: "invbroker", method: "ImportExportWithPlanet", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R14 inventory depth. Three of the four operations need NO new pair —
  // they are the listed methods called with arguments R3 hardcoded away:
  //   split a stack  = Add(itemID, sourceLocationID, qty=<partial>)  — the SAME
  //                    Add, with a qty short of the whole stack (across
  //                    containers or in place).
  //   re-merge       = MultiMerge(ops, sourceContainerID)            — already listed.
  //   open container = GetInventoryFromId(containerItemID) then List() with NO
  //                    flag. Containers are NOT a distinct protocol surface:
  //                    the bind is byte-for-byte the ship-cargo bind, and
  //                    container contents carry flagID 0 (not 4/5), so a
  //                    flag-scoped List would answer empty. Container-ness is a
  //                    purely CLIENT-side static-data test (groupID/categoryID
  //                    + singleton) — the server has no notion of it here.
  // So R14's inventory half adds exactly two pairs:
  //
  // MultiAdd(itemIDs, sourceLocationID, flag=<dest>) is the batch sibling of
  // Add — one call moves a multi-selection instead of N round-trips. It
  // dispatches on the DESTINATION binding, exactly like Add.
  declare({ service: "invbroker", method: "MultiAdd", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // TrashItems(itemIDs, locationID) DESTROYS items. It is listed because it is
  // the only retail way to discard, and it is fenced the same way R12 fenced
  // DestroyFitting: the BFF refuses the route outright without an explicit
  // `confirm: true`, and the web UI puts a two-step confirm in front of that.
  // Unlike the container methods it dispatches on the inventory-MANAGER
  // moniker (Moniker('invbroker', (stationID, groupStation))), not on a
  // per-container binding — the handler reads the location from its arguments.
  declare({ service: "invbroker", method: "TrashItems", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R14 corporation hangars. The corp hangar is the station hangar with two
  // differences, and NEITHER needs a new invbroker pair:
  //   - the binding is the corporation's OFFICE at this station
  //     (GetInventoryFromId(officeID)) instead of the stationID, and
  //   - contents are scoped by a DIVISION flag 115..121 (flagCorpSAG1..7), plus
  //     184 (flagCorpGoalDeliveries), instead of flag 4.
  // List/Add/MultiAdd/GetCapacity are then the ordinary already-listed methods.
  // So the corp half adds exactly two pairs, both plain READS:
  //
  // officeManager.GetMyCorporationsOffices answers the caller's corporation's
  // offices (a rowset of leases) — this is how the bridge learns WHICH office
  // to bind at the docked station. It is the read-only sibling of RentOffice /
  // UnrentOffice / TrashImpoundedOffice, none of which are listed.
  //
  // ⚠ IDENTITY: the rowset's `officeID` column is the office's ITEM id
  // (resolveClientOfficeID -> office.itemID), while corp hangar CONTENTS sit at
  // office.officeID — a SEPARATELY allocated counter. The two are not equal.
  // GetInventoryFromId accepts any of officeID/officeFolderID/itemID and
  // normalizes the bound context to office.officeID, so BINDING with the rowset
  // value is correct; but a caller must never assume that value is also the
  // items' locationID. The bridge therefore takes each row's own locationID
  // from the List result when it needs a source location.
  declare({ service: "officeManager", method: "GetMyCorporationsOffices", kind: "read", scope: "character", paths: ["call"] }),
  // corpRegistry.GetCorporation answers the corporation row, which carries the
  // seven free-text division names (division1..division7). It is listed so the
  // browser can label a division by its NAME rather than a flag number — the
  // R7d "no visible numeric IDs" invariant applies to division flags too.
  // Every mutating corpRegistry sibling stays refused.
  declare({ service: "corpRegistry", method: "GetCorporation", kind: "read", scope: "character", paths: ["call"] }),
  // R12 ship fitting. Fitting is NOT a dedicated service — it is this same
  // invbroker bound-object two-step with a SLOT flag instead of flag 4/5:
  //   fit    = ship binding . Add(moduleItemID, sourceLocationID, {flag:<slot>})
  //   unfit  = hangar/ship binding . Add(moduleItemID, shipID, {flag:4|5})
  // so `Add` (already listed above) carries both, and only two pairs are new.
  //
  // ListByFlags reads the fit: one call over the slot-flag ranges answers with
  // the fitted module rows (itemID/typeID/flagID) per slot, instead of one
  // List(flag) round-trip per slot. It is a plain read, the flag-scoped sibling
  // of List.
  declare({ service: "invbroker", method: "ListByFlags", kind: "read", scope: "character", paths: ["call","bound"] }),
  // DestroyFitting is the rig path: rigs cannot be unfitted, so removing one
  // DESTROYS it. It is listed because that is the only retail way to clear a
  // rig slot, and the BFF gates it behind an explicit confirmation flag (and
  // the web UI behind a two-step confirm) so it can never be a stray click.
  declare({ service: "invbroker", method: "DestroyFitting", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // dogmaIM: the fitting READ (resources + which modules are online) and the
  // online/offline actions. All four are TOP-LEVEL calls on the docked session
  // — each handler resolves the character's active ship from the session
  // itself, so no bind step is involved (unlike invbroker/ship/agentMgr).
  //
  // ShipGetInfo answers the active ship's dogma attribute dict, which carries
  // CPU output/load, powergrid output/load, capacitor capacity/charge/recharge,
  // calibration used/capacity and the per-family slot counts. ShipOnlineModules
  // answers the flat list of fitted module itemIDs that are currently online —
  // a cheap, side-effect-free per-module state read.
  //
  // GetAllInfo is DELIBERATELY NOT listed: it would serve the same read, but it
  // is the login/undock bootstrap call and fires post-response side effects
  // (afterCallResponse -> post-GetAllInfo charge refresh, post-undock dogma
  // multi-event, character dogma state sync). A panel refresh must not replay
  // a session bootstrap, and ShipGetInfo + ShipOnlineModules cover the read.
  declare({ service: "dogmaIM", method: "ShipGetInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "ShipOnlineModules", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // The online/offline actions. The handlers own the CPU / powergrid /
  // capacitor / max-group gating and answer a refusal with their OWN reason
  // (NOT_ENOUGH_CPU -> "You do not have enough CPU to online that module.",
  // NOT_ENOUGH_POWER -> the powergrid equivalent, NotEnoughCapacitorForOnline,
  // CannotOnlineReachedMaxGroupOnline, ...). The bridge surfaces that reason
  // verbatim and never pre-judges fitting validity itself.
  declare({ service: "dogmaIM", method: "SetModuleOnline", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "TakeModuleOffline", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // ship: Moniker('ship',(stationID,groupStation)) -> Board (Step 7). The bind
  // is MachoBindObject; Board makes a hangar ship active on the docked session.
  declare({ service: "ship", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "ship", method: "Board", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R4 agents + courier missions (agentMgr — the courier arc, inventory Steps
  // 2/3/4/11/12). GetAgents is a plain top-level read of the station's agent
  // roster. The rest are the retail bound-object two-step: the agent moniker is
  // Moniker('agentMgr', agentID) via GetAgentMoniker -> MachoBindObject (bind),
  // and DoAction/GetMission*/GetAgentLocationWrap/GetStandingGainsForMission
  // dispatch on that bound agent. GetMyJournalDetails is reachable both
  // top-level (whole journal) and bound (filtered to the agent), so it is
  // listed once and works on either seam. DoAction drives the whole
  // conversation: DoAction(None) opens it, DoAction(<accept actionID>) accepts
  // a courier in person (a synchronous outcome), and DoAction(<decline>) is the
  // one deferred outcome (see the deferred-call-response handling below).
  declare({ service: "agentMgr", method: "GetAgents", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "agentMgr", method: "DoAction", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetMissionBriefingInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetMissionObjectiveInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetMissionKeywords", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetAgentLocationWrap", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetStandingGainsForMission", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GetMyJournalDetails", kind: "read", scope: "character", paths: ["call","bound"] }),
  // R6 courier completion (inventory Step 12): the post-completion pull reads a
  // wallet/LP/standings panel issues after Complete pays out. These are plain
  // TOP-LEVEL server-tier reads on the docked session (no bind step — the client
  // accessors return bare sm.RemoteSvc('account'|'LPSvc'|'standingMgr')). The
  // mission journal read (agentMgr.GetMyJournalDetails, above) is the fourth
  // Step-12 read and is already allowlisted, and Complete itself is
  // agentMgr.DoAction (a synchronous outcome like accept, already allowlisted) —
  // so R6 adds no completion pair, only these three read-only pairs. Each is a
  // deny-by-default (service, method) pair; only own-character personal reads are
  // exercised (GetCashBalance(0), no accountKey/corp variant).
  declare({ service: "account", method: "GetCashBalance", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "GetAllMyCharacterWalletLPBalances", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "GetMyEvermarkDonationEligibility", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "standingMgr", method: "GetCharStandings", kind: "read", scope: "character", paths: ["call"] }),
  // R55 Standings page: the rest of the retail standings panel's reads
  // (eve/client/.../neocom/charsheet/standingsPanel). GetCharStandings above is
  // "NPCs to my character"; GetCorpStandings is "NPCs to my corp" — both plain
  // TOP-LEVEL reads scoped server-side off the docked session
  // (Handle_GetCharStandings/GetCorpStandings key off session.characterID /
  // session.corporationID, no args). GetStandingTransactions(fromID, toID) is the
  // per-entity standings HISTORY the panel shows for a character row, and
  // GetStandingCompositions(fromID, toID) the per-member breakdown it shows for a
  // corp row — both take (fromID, toID) positional args and answer read-only
  // (standingRuntime.getStandingTransactions / getStandingCompositions). All four
  // are reads; every mutating standingMgr sibling (SetStanding/SetPlayerStanding/
  // the NPC-standing setters) stays refused. standing2 is a DISTINCT service name
  // and is NOT listed.
  declare({ service: "standingMgr", method: "GetCorpStandings", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "standingMgr", method: "GetStandingTransactions", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "standingMgr", method: "GetStandingCompositions", kind: "read", scope: "character", paths: ["call"] }),
  // R50 Corp Wallet tab: the per-division corporation balances the retail corp
  // wallet window reads (eve/client/.../wallet/panels/corp/corpDivisionsPanel.py
  // calls sm.GetService('account').GetWalletDivisionsInfo()). A plain TOP-LEVEL
  // read on the docked session — same `account` service, same seam as
  // GetCashBalance, no bind step (GetAccountMgr() is sm.RemoteSvc('account')).
  // Handle_GetWalletDivisionsInfo scopes off session.corporationID and answers a
  // read-only list<KeyVal{key,balance}>; it writes nothing. This is the ONE
  // corp-wallet pair — the corp variant of GetCashBalance is DELIBERATELY not
  // reached (this all-divisions read supersedes it for the panel), and every
  // mutating account sibling (transfers) stays refused.
  declare({ service: "account", method: "GetWalletDivisionsInfo", kind: "read", scope: "character", paths: ["call"] }),
  // R54 Wallet ledger (personal): the transactions + journal the retail wallet
  // window reads (eve/client/.../wallet/panels/transactionsPanel.py ->
  // accountsvc._GetPersonalTransactions issues GetTransactions(accountingKeyCash,
  // year, month, False); GetJournal backs the journal panel). Plain TOP-LEVEL
  // reads on the docked session -- same `account` service/seam as GetCashBalance,
  // no bind step. The BFF issues ONLY the personal variant (args[3]/isCorpWallet
  // = 0, accountKey = 1000 CASH); the corp branch (args[3] = 1) is DELIBERATELY
  // never passed, and even if it were it only ever reads the session's OWN
  // corporation's ledger (scoped off session.corporationID). GetEntryTypes is the
  // ref-type -> label static map (entryTypeID -> entryTypeName) the journal panel
  // uses to render "Player Trading" instead of a code (accountsvc.GetRefTypeKeyByID).
  // All three are read-only; every mutating account sibling (GiveCash/transfers)
  // stays refused.
  declare({ service: "account", method: "GetJournal", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "account", method: "GetTransactions", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "account", method: "GetEntryTypes", kind: "read", scope: "character", paths: ["call"] }),
  // R5a manually-stepped space movement (undock -> warp -> jump -> dock;
  // inventory Steps 7/8/9). These are the atomic moves the retail client's
  // client-side autopilot issues; the browser sequences them via buttons, and
  // EveJS's existing space handlers stay authoritative for each move (no
  // server-side travel job — roadmap section 7). The persistent browser-backed
  // session participates in space the same way a retail socket session does:
  // Handle_Undock runs undockSession(session), which attaches the session to a
  // space scene (session._space) via applyCharacterToSession + spaceRuntime,
  // exactly like a retail undock. No new session-carry code is needed — the
  // persistent session already carries the duck-typed fields + notification
  // surfaces the space runtime reads (the same shape the space parity tests
  // hand to undockSession/dockSession).
  //
  // ship.Undock (Moniker('ship',(stationID,groupStation)).Undock) is a
  // TOP-LEVEL call on the docked session: Handle_Undock resolves the ship from
  // the session, so it does not need the ship bound-object OID. onlineModules
  // is a kwarg (never positional).
  declare({ service: "ship", method: "Undock", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // beyonce (the remote park, Moniker('beyonce', solarsystemID) via
  // michelle.GetRemotePark()) is the bound-object two-step R3 established:
  // beyonce.MachoBindObject mints the bound park handle, and the Cmd* methods
  // dispatch on it. Each Cmd* handler operates on the in-space session
  // (session._space) — warpToStuffAutopilot warps to a gate/celestial,
  // setSpeedFraction/followBall approach, stargateJump changes system, and
  // dock returns to a station. The autopilot decide-loop that sequences them
  // is R5b (client-side); R5a issues each move by an explicit button.
  declare({ service: "beyonce", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "beyonce", method: "CmdWarpToStuffAutopilot", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdWarpToStuff", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdSetSpeedFraction", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdFollowBall", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdStargateJump", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdDock", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R13 flight fidelity: the remaining in-space flight verbs the retail
  // right-click menu offers. Only THREE new pairs are needed, because two of
  // the "missing" verbs are the SAME server methods already allowlisted above,
  // simply called with the arguments R5a hardcoded away:
  //   - keep at range IS CmdFollowBall(targetID, range) with a non-zero range
  //     (the autopilot's approach is the same method at range 0.0), and
  //   - warp at range IS CmdWarpToStuff("item", itemID) with a minRange kwarg.
  // Orbit / align / stop have no such stand-in, so they are added here. Each is
  // still a deny-by-default (service, method) pair. (⚠ CmdGotoPoint /
  // CmdGotoBookmark / CmdAbandonLoot / CmdFleetTagTarget / CmdJumpThroughFleet —
  // named here through R102 — are allowlisted by the R103 WB-BEYONCE WRITES batch
  // below, confirm-gated at the BFF; the remaining free-flight / fleet-beacon
  // siblings CmdGotoDirection / CmdSteerDirection / CmdBridgeToFleetModuleBeacon
  // stay refused before dispatch.)
  //
  // CmdAlignTo takes KWARGS only (dstID / bookmarkID, exactly one non-null);
  // CmdOrbit takes [targetID, range]; CmdStop takes no arguments and — as in
  // retail — is the verb that also cancels client-side navigation, so the
  // browser autopilot aborts alongside it (that half is client-side).
  declare({ service: "beyonce", method: "CmdOrbit", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdAlignTo", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdStop", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R103 PLUMBING sweep — WB-BEYONCE: the 7 Phase-4 BOUND nav/bookmark WRITES that
  // ride the SAME beyonce remote-park bind (Moniker("beyonce", solarSystemID) via
  // beyonce.MachoBindObject, allowlisted above) the autopilot movement path uses.
  // Free-flight goto (point / bookmark), loot abandonment, a fleet target tag, the
  // fleet jump-beacon jump, and the two in-space bookmark creators. Reachable ONLY
  // via confirm-gated BFF POST routes (the browser must send `confirm:true` or the
  // route refuses before any dispatch); dispatched as BOUND methods off
  // parkBindSpec(session.solarSystemID) (mirrors the R5a/R13 movement verbs). The
  // solar system is resolved from the SESSION's own live flight, never caller-sent.
  //
  // ⚠ OWNERSHIP: every one of these resolves ship / scene / char from the SESSION
  // (spaceRuntime.<op>(session, …) / fleetRuntime.<op>(session, …) / creatorID =
  // session.characterID for the bookmark writers). CmdJumpThroughFleet takes a
  // fleet-mate's (charID, shipID) but validates it against the SESSION's own fleet
  // membership (fleet.members.get(otherCharID)) and the bridge is looked up scoped
  // to the session char — the legitimate cyno-jump mechanism, not caller-forgeable.
  // No caller-supplied foreign ship id — NO handoff-doc flag.
  declare({ service: "beyonce", method: "CmdGotoPoint", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdGotoBookmark", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdAbandonLoot", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdFleetTagTarget", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "CmdJumpThroughFleet", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "BookmarkLocation", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "beyonce", method: "BookmarkScanResult", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // structureJumpBridgeMgr.CmdJumpThroughStructureStargate is the server-tier
  // alternative jump through an Upwell jump gate (autopilot.py:349). The BFF
  // first resolves GetJbStructureDestination from the same held session so its
  // readiness barrier is pinned to server-owned topology, not a browser-sent
  // destination. NPC stargates use beyonce above.
  declare({ service: "structureJumpBridgeMgr", method: "GetJbStructureDestination", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "structureJumpBridgeMgr", method: "CmdJumpThroughStructureStargate", kind: "mutation", scope: "character", paths: ["call"] }),
  // R15 industry READS (blueprints / jobs / facilities). The whole industry
  // retail surface is TOP-LEVEL (sm.RemoteSvc) — there is no MachoBindObject
  // step anywhere in it — so these ride the ordinary callMethod seam with no
  // new bridge machinery. Every pair below is side-effect free.
  //
  // blueprintManager.GetBlueprintDataByOwner(ownerID, facilityID|None) is THE
  // blueprint-list call: it answers [list<blueprintInstance>, dict<facilityID ->
  // count>] and each instance carries materialEfficiency / timeEfficiency /
  // runs / locationID / jobID directly, so no per-blueprint follow-up read is
  // needed. GetBlueprintData (one instance by itemID) is listed because the
  // install flow re-reads a SINGLE blueprint after a mutation to prove what
  // actually applied, rather than trusting a 200.
  declare({ service: "blueprintManager", method: "GetBlueprintDataByOwner", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "blueprintManager", method: "GetBlueprintData", kind: "read", scope: "character", paths: ["call"] }),
  // industryManager reads. GetJobsByOwner(ownerID, includeCompleted) takes
  // session.charid for personal jobs or session.corpid for corporation jobs;
  // the bridge only ever passes the character's own id. GetJob(jobID) is the
  // single-job re-read after install/deliver/cancel. GetJobCounts(charID)
  // answers {activityID: usedSlots} — how many job slots are in use.
  declare({ service: "industryManager", method: "GetJobsByOwner", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "industryManager", method: "GetJob", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "industryManager", method: "GetJobCounts", kind: "read", scope: "character", paths: ["call"] }),
  // facilityManager reads. GetFacilities() is region-scoped off the session's
  // own regionid (set by applyCharacterToSession), so it needs no arguments and
  // cannot be pointed at another region. GetMaxActivityModifiers() answers the
  // per-activity modifier ceiling the panel shows alongside each facility.
  // GetFacilityLocations(facilityID, ownerID) answers the input/output hangar
  // CHOICES for an install — a read, listed here because the install flow must
  // offer them before it can send a job.
  declare({ service: "facilityManager", method: "GetFacilities", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "facilityManager", method: "GetMaxActivityModifiers", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "facilityManager", method: "GetFacilityLocations", kind: "read", scope: "character", paths: ["call"] }),
  // ⚠ facilityManager.SetFacilityTaxes is DELIBERATELY ABSENT. It is a
  // corp-admin mutator that rewrites what every member of a corporation pays to
  // use a structure — out of scope for a player-facing industry panel, and it
  // stays refused before dispatch like every other unlisted sibling.
  //
  // R15 industry MUTATORS. These are the three real state changes industry
  // makes, and installing is the expensive one: installIndustryJob CONSUMES
  // MATERIALS out of a hangar and CHARGES THE WALLET before it writes the job.
  // So it is fenced the same way R12 fenced DestroyFitting and R14 fenced
  // TrashItems — the BFF refuses the route outright without an explicit
  // `confirm: true`, and the web UI puts a two-step confirm in front of that.
  //
  // InstallJob takes ONE POSITIONAL DICT (the shape industry.Job.dump()
  // produces; parseIndustryRequest reads it). The server RECOMPUTES materials,
  // time and cost from the blueprint definition plus facility modifiers, so the
  // client's own cost/time/materials fields are advisory — what actually gets
  // charged is the server's quote.
  declare({ service: "industryManager", method: "InstallJob", kind: "mutation", scope: "character", paths: ["call"] }),
  // CompleteJob(jobID, solarSystemID) IS delivery — it grants the products and
  // marks the job delivered. CancelJob(jobID, solarSystemID) stops a running
  // job and returns the blueprint, but does NOT refund the materials or the
  // installation fee, which is why the UI confirms it too.
  declare({ service: "industryManager", method: "CompleteJob", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "industryManager", method: "CancelJob", kind: "mutation", scope: "character", paths: ["call"] }),
  // industryManager.CompleteManyJobs is the BATCH CompleteJob — a batch delivery
  // is exactly the kind of action a stray click should not fire across a whole job
  // list, so it is confirm-gated at the BFF. It is allowlisted by the R93 WRITES
  // batch (see the R93 block below), not absent.
  //
  // industryMonitor is the retail INSTALL PREVIEW. ConnectJob(<job dict>)
  // answers (monitorID, availableMaterials) — how much of each required
  // material the player actually has at the input location — which is what
  // turns the confirm step into an informed decision instead of a guess.
  // It is not a pure read (it persists a monitor row), so DisconnectJob is
  // listed alongside it and the BFF always releases the monitor it opened.
  declare({ service: "industryMonitor", method: "ConnectJob", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "industryMonitor", method: "DisconnectJob", kind: "mutation", scope: "character", paths: ["call"] }),
  // R16 market READS. Like industry, the whole retail market surface is
  // TOP-LEVEL (sm.ProxySvc('marketProxy')) — no MachoBindObject step — so these
  // ride the ordinary callMethod seam and add no bridge machinery.
  //
  // ⚠ THE SERVICE-NAME TRAP. There are TWO market services registered, and the
  // obvious one is the wrong one. `marketService.js` (service name "market") is
  // a DEAD STUB: every one of its methods answers an empty rowset. The live
  // implementation — daemon-backed order books, escrow, broker fees, wallet
  // debits — is `marketProxyService.js`, registered as **"marketProxy"**.
  // Allowlisting "market" would produce a market page that renders perfectly
  // and is silently, permanently empty, which reads as a bridge bug. Only
  // marketProxy pairs are listed here, and "market" is deliberately absent.
  //
  // ⚠ EXTERNAL DEPENDENCY. marketProxy talks to an out-of-process market daemon
  // over TCP 127.0.0.1:40111 (marketDaemonClient). When that daemon is down,
  // every daemon-backed read throws MarketUnavailable rather than answering
  // empty — so a market panel with no rows means "no orders", and a market
  // panel with an error means "check the daemon", and the two are
  // distinguishable. The BFF surfaces the daemon failure as its own read error
  // instead of blanking the page.
  //
  // ⚠ EVERY marketProxy READ IS SESSION-SCOPED, and that is the security
  // property that matters: GetOrders scopes to session.regionid, GetCharOrders
  // /GetMarketOrderHistory/CharGetTransactions/GetCharEscrow to session.charid,
  // GetStationAsks to session.stationid, GetSystemAsks to session.solarsystemid2
  // and GetRegionBest to session.regionid. None of them take an owner or a
  // location argument, so a caller cannot point any of them at another
  // character, another station or another region. The only argument any read
  // takes is a typeID (or a fromDate), which selects WHAT to look at, never
  // WHOSE.
  //
  // StartupCheck() is the daemon liveness probe retail issues before it opens a
  // market window; it answers None when the daemon is reachable and throws
  // otherwise, which is exactly the signal the panel needs to tell the player
  // "the market is not answering right now" instead of "you have no orders".
  declare({ service: "marketProxy", method: "StartupCheck", kind: "read", scope: "character", paths: ["call"] }),
  // GetOrders(typeID) is THE order-book read: it answers a 2-tuple
  // [sellsRowset, buysRowset] of blue.DBRow rows for that type across the
  // session's own region, each row carrying price / volRemaining / stationID /
  // range / minVolume / jumps.
  declare({ service: "marketProxy", method: "GetOrders", kind: "read", scope: "character", paths: ["call"] }),
  // The player's OWN market position: open orders, closed-order history,
  // completed transactions, and how much ISK / how many items are locked in
  // escrow behind their open orders.
  declare({ service: "marketProxy", method: "GetCharOrders", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetMarketOrderHistory", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "CharGetTransactions", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetCharEscrow", kind: "read", scope: "character", paths: ["call"] }),
  // Price history for a type: the daily low/high/average and traded volume.
  // "Old" and "new" are the two halves retail's price graph draws (the daemon
  // answers one history and the service splits it), so both are listed.
  declare({ service: "marketProxy", method: "GetOldPriceHistory", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetNewPriceHistory", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetHistoryForManyTypeIDs", kind: "read", scope: "character", paths: ["call"] }),
  // The "what is cheapest near me" summaries: best ask at this station, in this
  // system, and across the region. All three scope off the session's own
  // location and take no arguments.
  declare({ service: "marketProxy", method: "GetStationAsks", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetSystemAsks", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetRegionBest", kind: "read", scope: "character", paths: ["call"] }),
  // ⚠ marketProxy.GetCorporationOrders / CorpGetTransactions were DELIBERATELY
  // ABSENT here (corp market scope out of R16's slice) — the R62 plumbing sweep
  // below now allowlists them as READS, so they moved to the R62 pairs list.
  //
  // ⚠ THE PLEX READS were DELIBERATELY ABSENT here too (GetPlexOrders /
  // GetPlexBest / GetPlexHistory / GetPlexOldPriceHistory / GetPlexNewPriceHistory)
  // — the R62 batch below allowlists all five (PLEX trades through a dedicated
  // service path but the reads are session-region-scoped like the order book).
  // The PLEX WRITES (PlacePlexSellOrder / ModifyPlexCharOrder — real-money-
  // adjacent) and the batch BuyMultipleItems stayed DELIBERATELY ABSENT here for
  // most of the sweep; the R106 FINANCIAL batch (see below) now allowlists all
  // three, BFF confirm-gated + never fired live.
  //
  // ⚠ marketProxy.marketQuote DOES NOT EXIST AND IS NOT MISSING. `marketQuote`
  // is a CLIENT-LOCAL retail service: caching, sorting, jump-distance filtering,
  // skill-based order limits and best-bid matching are all implemented in the
  // client, not the server. The browser implements that logic itself
  // (web/src/bridge/market.ts); there is no server call to allowlist.
  //
  // R16 market WRITES. These are the first calls in the whole web-client ladder
  // that SPEND THE PLAYER'S ISK, and they spend it for real: the handlers run
  // debitCharacterWallet / creditCharacterWallet, write escrow records, charge
  // a broker's fee and an SCC surcharge, and enforce skill-gated order limits.
  // They are fenced exactly as R12's DestroyFitting, R14's TrashItems and R15's
  // InstallJob are — the BFF refuses each route outright without an explicit
  // `confirm: true`, and the web UI puts a two-step confirm in front of that
  // showing the item, price x quantity, the ESTIMATED broker's fee and the
  // player's current ISK.
  //
  // ⚠ EXACT POSITIONAL SIGNATURES. Each of these reads its arguments by INDEX;
  // there are no kwargs anywhere in the market surface, and a mis-ordered
  // argument list is a silently different order, not an error.
  //
  // PlaceBuyOrder([stationID, typeID, price, quantity, orderRange, minVolume,
  //                duration, useCorp, expectedBrokersFee])
  //   The retail client rounds `price` to 2dp and REJECTS a price above
  //   MARKET_MAX_ORDER_PRICE before sending; the bridge does the same, so the
  //   player gets a clear message instead of an opaque server refusal.
  //   `useCorp` is always false — assertPersonalMarketOnly refuses otherwise,
  //   and corp market scope is out of slice.
  //
  // ⚠ `expectedBrokersFee` IS A RATE, NOT AN AMOUNT, and it is a CHECK, not a
  //   payment. validateExpectedBrokerFeePercentage compares it against the
  //   character's real brokerCommissionRate and REFUSES the whole order with
  //   MktBrokersFeeUnexpected2 if they differ — its purpose is to stop a player
  //   being charged a rate other than the one they were shown. The browser
  //   cannot compute that rate: it depends on the character's Broker Relations
  //   level and their standings toward the station's owner, and NO allowlisted
  //   read answers either. Sending a guess would refuse legitimate orders from
  //   any trained trader. So the bridge sends null (the documented "do not
  //   check" value) and the honesty is delivered the other way round: the panel
  //   labels its 3% figure an ESTIMATE and reports the amount the server
  //   ACTUALLY charged, from a wallet re-read, once the order lands.
  declare({ service: "marketProxy", method: "PlaceBuyOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  // PlaceMultiSellOrder([itemList, useCorp, duration, expectedBrokersFee])
  //   Selling is item-based, not type-based: each itemList entry must carry
  //   {itemID, typeID, stationID, price, quantity} because the goods being sold
  //   are specific stacks out of a specific hangar, which the handler moves
  //   into escrow. There is no single-sell method — this one call is the whole
  //   sell surface.
  declare({ service: "marketProxy", method: "PlaceMultiSellOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  // CancelCharOrder([orderID, regionID])
  //   ⚠ The server IGNORES regionID and reads only args[0]; it re-derives the
  //   region from the order it loads. The trailing argument is still sent
  //   because that is the retail shape. Cancelling a BUY order refunds the ISK
  //   held in escrow but NOT the broker's fee already paid; cancelling a SELL
  //   order moves the goods back to the seller.
  declare({ service: "marketProxy", method: "CancelCharOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  // ModifyCharOrder([orderID, newPrice, bid, stationID, solarSystemID,
  //                  oldPrice, range, volRemaining, issueDate])
  //   ⚠ The server reads only args[0] and args[1] and RE-DERIVES everything
  //   else from the order it loads — so the seven trailing arguments cannot
  //   change the outcome, and a client that got one wrong would not be
  //   corrected by an error. They are sent anyway because the shape is the
  //   retail one. Repricing charges a modification fee and, on a buy order,
  //   adjusts the escrow up or down.
  declare({ service: "marketProxy", method: "ModifyCharOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  // R106 (WB-MARKET, the LAST plumbing batch — CLOSES THE SWEEP). The three
  // FINANCIAL marketProxy writes deferred the whole sweep because they SPEND /
  // COMMIT real value. The operator EXPLICITLY authorized them on 2026-07-23.
  // Each is CONFIRM-GATED at the BFF (requireWriteConfirmation refuses 400
  // CONFIRMATION_REQUIRED with NO dispatch unless confirm:true) with an
  // extra-explicit financial confirm message, and NONE is ever fired live in
  // the plumbing pass — reachability-only.
  //   • PlacePlexSellOrder([entry{itemID,typeID,stationID,price,quantity},
  //     useCorp, durationDays, expectedBrokerFee]) — lists PLEX for sale on the
  //     live market. Session-scoped (executeSellEntry works from the session's
  //     own inventory; useCorp asserted personal-only).
  //   • ModifyPlexCharOrder([orderID, newPrice, ...retail-tail]) — re-prices one
  //     of the caller's own PLEX orders. Delegates to Handle_ModifyCharOrder,
  //     which loads the order via loadCharacterOrderOrThrow — an OWNER CHECK that
  //     throws unless order.owner_id === session characterID. Not a foreign-order
  //     mutator.
  //   • BuyMultipleItems([stationID, itemList, useCorp]) — batch instant-buy that
  //     SPENDS ISK immediately, once per list entry, from the SESSION char's
  //     wallet (characterID/regionID read from the session; useCorp asserted
  //     personal-only). The most consequential of the three. A stray click cannot
  //     fire it: the BFF confirm-gate stands in front.
  declare({ service: "marketProxy", method: "PlacePlexSellOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "ModifyPlexCharOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "BuyMultipleItems", kind: "mutation", scope: "character", paths: ["call"] }),
  //
  // R17 MAIL. The whole retail mail surface is TOP-LEVEL (sm.RemoteSvc('mailMgr'))
  // — no MachoBindObject step — so these four ride the ordinary callMethod seam
  // and add no bridge machinery.
  //
  // ⚠ THE INBOX IS A DELTA SYNC, NOT A LIST CALL. There is no "give me my mail"
  // method. SyncMail(firstID, lastID) takes the min and max messageID the CLIENT
  // already holds and answers only what changed on either side of that window:
  // {newMail, oldMail, mailStatus}. A cold client — which the browser always is,
  // because it caches nothing across a page load — passes [null, 0], and that
  // is the whole inbox. Passing the wrong pair silently returns a partial
  // mailbox rather than an error, so the BFF always cold-starts.
  declare({ service: "mailMgr", method: "SyncMail", kind: "read", scope: "character", paths: ["call"] }),
  // GetMailHeaders([[messageID, ...]]) backfills any messageID that appeared in
  // the sync's mailStatus rows but whose header the client does not hold. ⚠ The
  // argument is a LIST NESTED IN args[0], not a spread of ids.
  declare({ service: "mailMgr", method: "GetMailHeaders", kind: "read", scope: "character", paths: ["call"] }),
  // GetBody(messageID, shouldMarkAsRead) — the message text.
  //
  // ⚠ IT RETURNS A ZLIB-DEFLATED BUFFER, NOT TEXT. mailState.getCompressedBody
  // answers zlib.deflateSync(body), which crosses the bridge JSON-serialized as
  // {type:"Buffer", data:[...]}. The BFF inflates it (zlib.inflateSync) and
  // hands the browser plain text; the browser never sees a compressed byte.
  // Rendering the raw return would show the player a wall of numbers.
  //
  // ⚠ IT IS A WRITE WHEN shouldMarkAsRead IS 1: it clears the unread bit and
  // pushes OnMailUpdatedByExternal to the character's OTHER sessions. Opening a
  // message is the player's own deliberate act, so it needs no confirm gate —
  // but it is the reason this pair is not merely a read.
  declare({ service: "mailMgr", method: "GetBody", kind: "read", scope: "character", paths: ["call"] }),
  // SendMail([toCharacterIDs, toListID, toCorpOrAllianceID, title, body,
  //           isReplyTo, isForwardedFrom])
  //   ⚠ EXACT POSITIONAL SIGNATURE, read by index in Handle_SendMail; a
  //   mis-ordered list is a silently different message, not an error.
  //   ⚠ args[0] IS A LIST of characterIDs on the WAY IN (it runs through
  //   normalizePositiveIDList) even though the header rows read back a
  //   COMMA-JOINED STRING on the way out. The two shapes are not symmetric.
  //   The bridge only ever sends a character list: toListID and
  //   toCorpOrAllianceID are sent as null, because mailing lists are a separate
  //   service and corp/alliance-wide mail fans out to every member — neither is
  //   in this slice.
  declare({ service: "mailMgr", method: "SendMail", kind: "mutation", scope: "character", paths: ["call"] }),
  // R86 Phase-3 top-level WRITES — mail (W-MAIL) + mailing lists (W-MLIST), the
  // FIRST writes batch. Every one is confirm-gated at the BFF (a stray click or
  // stray POST cannot fire it) and every one derives its mailbox / membership
  // from the SESSION character (resolveSessionCharacterID) — no arg a browser
  // sends redirects the mutation at another character's mailbox. The two
  // permanent-delete writes (DeleteMail / EmptyTrash) are the extra-danger pair:
  // reachable and confirm-gated, but never fired on the live world.
  //
  // ⚠ ARG-INJECTION: these all take a caller-supplied messageID / labelID /
  // listID list. mailState scopes every mutation to the SESSION character's own
  // rows (a messageID the session does not own simply is not in its status
  // table, so the write is a silent no-op), so the mail writes are NOT a foreign
  // mutation. mailingListsMgr.Join/Leave take a listID the session does not
  // own — Join self-adds the session char, Leave self-removes; neither mutates
  // another character. Create allocates a new list owned by the session char.
  // None mutate a FOREIGN entity's state. Kept plumbed; see docs.
  declare({ service: "mailMgr", method: "MarkAsRead", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "MarkAsUnread", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "MoveToTrash", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "MoveFromTrash", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "MoveAllToTrash", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "MarkAllAsRead", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "DeleteMail", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "EmptyTrash", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "CreateLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "EditLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "DeleteLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "AssignLabels", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailMgr", method: "RemoveLabels", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailingListsMgr", method: "Create", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailingListsMgr", method: "Join", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "mailingListsMgr", method: "Leave", kind: "mutation", scope: "character", paths: ["call"] }),
  // ⚠ mailMgr's REMAINING mutators stay absent (ReplaceLabels, the *ByLabel /
  // *ByList bulk variants, PokePlayerAboutChatMsgGm) and so do mailingListsMgr's
  // MODERATION writes (Delete, KickMembers, Set*Access, welcome-mail). The
  // allowlisted set above is exactly what the mail panel drives.
  //
  // R17 CONTRACTS (READS ONLY). Like mail and market, the whole contract
  // surface is TOP-LEVEL (sm.ProxySvc('contractProxy')) — no MachoBindObject
  // step — so these ride the ordinary callMethod seam.
  //
  // ⚠ THE SERVICE-NAME TRAP, AND IT IS THE SAME SHAPE AS R16's. There are TWO
  // contract services registered and the obvious one is the wrong one.
  // `contractMgrService.js` (service name "contractMgr") is 86 lines of DEAD
  // STUBS: GetLoginInfo answers three empty rowsets, SearchContracts answers an
  // empty list, NumOutstandingContracts answers 0 — every method is hardcoded
  // empty and the retail client never calls it. The live implementation —
  // escrow, item transfer, wallet debits, courier delivery — is
  // `contractProxyService.js`, registered as **"contractProxy"**. Allowlisting
  // "contractMgr" would produce a contracts page that renders perfectly and is
  // silently, permanently empty, which is INDISTINGUISHABLE from the empty
  // world described below. Only contractProxy pairs are listed here,
  // "contractMgr" is deliberately absent, and a test refuses it BY NAME.
  //
  // ⚠ A PUBLIC BROWSE IS LEGITIMATELY EMPTY, AND THAT IS NOT A BUG. There is
  // NO NPC/seed contract generator anywhere in the repo — `createContract`
  // exists only in contractRuntimeState.js and its own handler, and nothing
  // calls it at startup. So SearchContracts answers nothing until a player
  // creates a contract, and the panel says so in as many words rather than
  // looking broken. Do not go hunting for a bug here.
  //
  // ⚠ SearchContracts IS KWARGS-ONLY. Handle_SearchContracts ignores `args`
  // entirely and reads every filter off `kwargs` (contractType, availability,
  // startNum, ...). Passing filters positionally silently searches with NO
  // filters at all — a browse that answers everything instead of couriers.
  declare({ service: "contractProxy", method: "SearchContracts", kind: "read", scope: "character", paths: ["call"] }),
  // The player's OWN contracts, three ways. All three scope off the SESSION:
  // GetMyCurrentContractList(isAccepted, forCorp) and
  // GetMyExpiredContractList(forCorp) take no owner at all.
  //
  // ⚠ GetContractListForOwner([ownerID, filtStatus, contractType, issuedBy])
  // DOES take an ownerID, and the server reads only args[0..2] — the trailing
  // argument and both documented kwargs (num, startContractID) are ignored, so
  // a caller cannot page it and a caller that thinks it can gets the first page
  // every time. It is listed because it is the only way to filter one's own
  // contracts BY STATUS, and the BFF only ever passes the session's own
  // characterID; it is the one read here that could name another owner, so the
  // browser never chooses that argument.
  declare({ service: "contractProxy", method: "GetContractListForOwner", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "GetMyCurrentContractList", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "GetMyExpiredContractList", kind: "read", scope: "character", paths: ["call"] }),
  // The summary counts behind the panel's headline (assignedToMe /
  // needsAttention / inProgress) — both session-scoped, neither takes an
  // argument.
  declare({ service: "contractProxy", method: "GetLoginInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "CollectMyPageInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetContract(contractID) — the detail bundle: the contract row, its items,
  // and its start/end route endpoints (which the panel renders as NAMES).
  declare({ service: "contractProxy", method: "GetContract", kind: "read", scope: "character", paths: ["call"] }),
  //
  // R91 Phase-3 top-level WRITES — contracts (W-CONTRACT, 11). Every one is
  // confirm-gated at the BFF (a stray click or stray POST cannot fire it). The
  // three ISK/item movers (AcceptContract, PlaceBid) and the four destructive
  // writes (DeleteContract, DeleteMultipleContracts + the two notification
  // deletes) plus the admin GM_ExpireContract are reachable + confirm-gated but
  // NEVER fired on the live world in the plumbing pass.
  //
  // ⚠ ARG-INJECTION — checked, GUARDED (unlike the contract READS): the write
  // handlers that take a caller-supplied contractID validate the contract's
  // party against the SESSION server-side. deleteContract throws unless
  // isIssuedBySession; acceptContract throws unless canAcceptContract (and
  // refuses "your own unassigned contract"); deleteMultipleContracts loops
  // deleteContract so inherits the guard. PlaceBid / FinishAuction / SplitStack /
  // the two notification deletes are SERVER-SIDE STUBS (return null/false) in
  // this world. GM_ExpireContract is GM-only and returns false for a normal
  // session (a 403-equivalent at the handler). Nothing added to
  // arg-injection-leak-handoff.md on the write side — the write guards hold.
  declare({ service: "contractProxy", method: "CreateContract", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "AcceptContract", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "CompleteContract", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "DeleteContract", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "DeleteMultipleContracts", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "PlaceBid", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "FinishAuction", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "SplitStack", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "DeleteNotification", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "DeleteContractNotification", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "contractProxy", method: "GM_ExpireContract", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  //
  // ⚠ contractProxy's REMAINING mutator stays absent: SetContractExpired
  // (Handle_SetContractExpired -> false stub) is out of slice and a test refuses
  // it BY NAME. The reads above are unchanged.
  //
  // --- R23 targeting + module activation (the GENERIC in-space action layer) --
  //
  // These six dogmaIM pairs are NOT a mining feature. Locking a target and
  // switching a module on are the two verbs behind EVERY in-space action in
  // this game: a mining laser, a turret, a launcher, a salvager, a remote
  // repper and an ewar module are all the same two calls with a different
  // module itemID and a different effect name. They are listed here once, as a
  // primitive, so a later combat goal adds NO new pairs at all.
  //
  // All six are TOP-LEVEL calls on the live in-space session: each handler
  // resolves the character's active ship and scene from the session itself, so
  // there is no bind step (unlike invbroker/beyonce/reprocessingSvc).
  //
  // AddTarget(targetID) -> [pendingFlag, targetIDList]. The handler owns every
  // lock rule (max locked targets, targeting range, sensor strength, already
  // locked, invalid/absent ball) and raises its OWN UserError; the bridge
  // surfaces that reason verbatim and never pre-judges a lock.
  declare({ service: "dogmaIM", method: "AddTarget", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // RemoveTarget(targetID) drops ONE lock; CancelAddTarget(targetID) aborts a
  // lock that is still in its pending/acquiring phase. Both return null, so the
  // BFF re-reads GetTargets to learn what actually happened.
  declare({ service: "dogmaIM", method: "RemoveTarget", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "CancelAddTarget", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // GetTargets() -> the flat list of currently locked target itemIDs. This is
  // the ONLY authority on what is locked: it is the read that turns a 200 from
  // AddTarget/RemoveTarget into proof.
  declare({ service: "dogmaIM", method: "GetTargets", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ RemoveTargets, ClearTargets and GetTargeters are DELIBERATELY ABSENT and
  // sit on the SAME service — a service-granular allowlist would have handed
  // the browser a one-call "drop every lock" and a read of who is locking YOU.
  // The page unlocks one target at a time, by name, so a stray click can only
  // ever cost one lock. GetTargeters is a threat-intel read the page does not
  // offer. All three are refused before dispatch, and a test names them.
  //
  // Activate(moduleItemID, effectName, targetID, repeat) turns a module ON.
  // `repeat` is -1 for a continuous cycle and 0 for a single cycle, exactly as
  // the retail client sends it. An unknown effect name is lowercased by the
  // handler, and an EMPTY effect name falls back to the module's own default
  // activation effect resolved from its typeID — so the browser never has to
  // know, or guess, which effect a given module runs. The handler owns
  // target-required, target-locked, range, capacitor, charge/crystal
  // compatibility and module-not-online, and answers each with its own reason.
  declare({ service: "dogmaIM", method: "Activate", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // Deactivate(moduleItemID, effectName) turns it back off.
  declare({ service: "dogmaIM", method: "Deactivate", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ Activate/Deactivate ALSO accept the "online" effect name, which is the
  // second route to the online/offline toggle already covered by
  // SetModuleOnline/TakeModuleOffline above. That is the handler's own
  // behaviour, not a widening: the same gating and the same refusals apply.
  //
  // --- R29: ammo. The one place the claim above was WRONG -------------------
  //
  // The R23 note says a later combat goal "adds NO new pairs at all". Firing
  // needed none — Activate above really is the whole verb. AMMO needed two,
  // and R29 proved it on the live wire rather than by reading:
  //
  //   * Loading a charge into an EMPTY module DOES work through the existing
  //     invbroker Add path (destination = the ship, flag = the module's own
  //     slot flag). Measured: 1x EMP M moved into a 220mm AutoCannon's slot,
  //     hangar stack 500 -> 499. But Add moves ONE ITEM PER CALL, so filling a
  //     turret means one round-trip per round — not a usable weapon.
  //   * SWAPPING one charge type for another through that same Add is a SILENT
  //     DECLINE. Measured: Fusion M -> a slot already holding EMP M answered
  //     200 with a null body and NO reason; the slot still held EMP M and the
  //     Fusion M source stack was still 500. liveFittingState.js raises
  //     CHARGES_USE_LOAD_AMMO, a string produced in exactly one place and
  //     mapped nowhere, so nothing reaches the caller.
  //
  // LoadAmmo(shipID, moduleIDs[], chargeItemIDs[], ammoLocationID) is the only
  // call that loads a full stack in one go and the only one that can replace a
  // charge already in a module. It reads its source from the ship's cargo hold
  // when ammoLocationID is the ship and from the station hangar otherwise, and
  // it owns every refusal itself — wrong charge group, wrong size, module not
  // found, not owned, not on this ship — so the bridge pre-judges nothing.
  declare({ service: "dogmaIM", method: "LoadAmmo", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // UnloadAmmo(shipID, moduleIDs[], destination) is the reverse, and is listed
  // WITH LoadAmmo deliberately: a rack that can only ever fill a module and
  // never empty one strands the charge, and the player's only way back would be
  // to unfit the weapon itself.
  declare({ service: "dogmaIM", method: "UnloadAmmo", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ LoadAmmoToBank is DELIBERATELY ABSENT. It sits on the same service and
  // would load every weapon in a bank from one call; the rack loads one module
  // at a time, by name, so a stray click can only ever cost one module's
  // charge. Refused before dispatch, and a test names it.
  //
  // --- R23 slice B: the mining loop ----------------------------------------
  //
  // Slice B adds no ACTION pairs at all. Mining a rock is slice A's generic
  // AddTarget + Activate with a mining laser's itemID; hauling the ore home is
  // R3's invbroker.Add. What is missing is one READ and the refinery.
  //
  // miningScanMgr.perform_scan() -> [[entityID, yieldTypeID, remainingQuantity]]
  // for every mineable ball in survey range. The survey scanner, and the retail
  // read that says HOW MUCH ore a rock has left. Session-scoped, takes no
  // argument, and is side-effect free.
  declare({ service: "miningScanMgr", method: "perform_scan", kind: "read", scope: "character", paths: ["call"] }),
  // reprocessingSvc: the retail bound-object two-step at a docked station. The
  // moniker is Moniker('reprocessingSvc', stationID) via MachoBindObject;
  // GetQuotes and Reprocess dispatch on that bound object.
  //
  // GetQuotes(itemRefs) -> [tax, efficiencyByTypeID, quotesByItemID]. A pure
  // read, and the source of the ISK TAX figure the page must show BEFORE the
  // player commits — reprocessing DEBITS that tax from the wallet.
  declare({ service: "reprocessingSvc", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  declare({ service: "reprocessingSvc", method: "GetQuotes", kind: "read", scope: "character", paths: ["call","bound"] }),
  // ⚠ Reprocess CONSUMES THE INPUT ITEMS AND CHARGES ISK. It is listed because
  // it is the only way to turn ore into minerals, and the BFF gates it behind
  // an explicit `confirm: true` flag (and the page behind a two-step
  // confirmation) exactly like invbroker.DestroyFitting — neither a stray click
  // nor a stray POST can consume a hold full of ore.
  declare({ service: "reprocessingSvc", method: "Reprocess", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // Station repair uses the same quote-then-confirm shape: GetRepairQuotes is
  // the read used to show the cost, while RepairItems is exposed only so the
  // companion's dedicated confirmation-gated repair route can commit it.
  declare({ service: "repairSvc", method: "GetRepairQuotes", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "repairSvc", method: "RepairItems", kind: "mutation", scope: "character", paths: ["call"] }),
  //
  // --- In-space ore compression ----------------------------------------------
  //
  // inSpaceCompressionMgr.CompressItemInSpace(itemID, facilityBallID) — the
  // fleet mechanic: a mining support ship on grid running an Industrial Core and
  // a compression module is a FACILITY, and a fleet-mate inside its range can
  // compress ore that is sitting in their own ship.
  //
  // It is listed for the same reason Reprocess is: it is the only way to do the
  // thing, and every guard that matters is the SERVER's, not the caller's.
  // `resolveInSpaceCompressionContext` (services/mining/miningIndustry.js) checks,
  // in this order, that the caller is in space, that the named ball exists in the
  // caller's own scene, that it has live compression typelists (i.e. the modules
  // really are running), that it is either the caller's OWN ship or one flown by
  // a character in the same FLEET, and that it is inside the facility's range.
  // The handler then refuses any item the caller does not own or that is not in
  // their own ship. So a caller cannot point this at a stranger's Rorqual, at a
  // ball in another system, or at somebody else's ore.
  //
  // ⚠ IT REPLACES THE STACK IN PLACE: the ore becomes its compressed type at the
  // same quantity (`compressInventoryItem`), which in this build is ~100x less
  // volume. Not destructive — compressed ore reprocesses to the same minerals —
  // but it is a mutation, so the BFF gates it behind an explicit `confirm: true`
  // like every other write on that side.
  declare({ service: "inSpaceCompressionMgr", method: "CompressItemInSpace", kind: "mutation", scope: "character", paths: ["call"] }),
  //
  // --- R25 slice A: drones ---------------------------------------------------
  //
  // Drones are the first thing in this bridge that keeps FIGHTING once the
  // browser stops asking. That is not a gap — it is the whole point, and it is
  // the server's behaviour, not ours: an idle combat drone AUTO-ENGAGES whatever
  // shoots the ship it was launched from (`droneRuntime.noteIncomingAggression`,
  // driven from the space runtime's damage path, gated on the drone's own
  // `behaviorSettings.aggressive`, which DEFAULTS TRUE). So the minimum viable
  // defence for a miner is LAUNCHING, not commanding. CmdEngage below is for
  // CHOOSING a victim; it is not what makes a player defended.
  //
  // ⚠ THE SERVICE SPLIT IS REAL AND NON-OBVIOUS. Launching and scooping are
  // `ship` (services/ship/shipService.js); every in-space drone ORDER is
  // `entity` (services/drone/entityService.js). One feature, two services, and
  // a reader who assumes "drones live on one service" allowlists half of it.
  //
  // ship.LaunchDrones([[itemID, qty], …], whoseBehalfID, ignoreWarning) moves
  // drones out of the ship's drone bay (flag 87) and materializes them in space.
  //
  // ⚠ IT ANSWERS 200 WHEN IT REFUSES. Handle_LaunchDrones returns an EMPTY dict
  // on outright failure, and on partial failure returns a dict whose per-itemID
  // list holds an ERROR TUPLE instead of a launched droneID. Bandwidth
  // (attribute 1271), the active-drone cap (attribute 352), a wrong flag and a
  // missing stack are all reported that way. Neither the BFF nor the page may
  // read a 200 as "it launched": the authority is the SPACE SNAPSHOT, which
  // projects every drone in space with its controller and its owner.
  declare({ service: "ship", method: "LaunchDrones", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // ship.ScoopDrone([droneItemIDs]) pulls drones back into the bay by hand.
  // CmdReturnBay below already scoops automatically once a returning drone is
  // within 2500 m, so this is the manual fallback for a drone that was
  // abandoned or left behind — not the normal recall path.
  declare({ service: "ship", method: "ScoopDrone", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //
  // entity.CmdEngage([droneIDs], targetID) — attack that ball.
  //
  // ⚠ It does NOT require the ship to have the target locked; the drone's own
  // visibility check is the gate. The page still drives it from the R23 locked
  // target, because "shoot the thing you deliberately locked" is the only
  // version of this a player can reason about — but that is a UI choice, not a
  // server rule, and the BFF does not pretend otherwise.
  declare({ service: "entity", method: "CmdEngage", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // entity.CmdReturnBay([droneIDs]) — come home. The runtime flies them back and
  // scoops them into the bay itself once they are inside 2500 m; there is no
  // second call to make.
  declare({ service: "entity", method: "CmdReturnBay", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // entity.CmdMineRepeatedly([droneIDs], targetID) — mining drones on a rock,
  // cycling until the rock is gone. Free yield alongside the R23 mining loop,
  // and the same call the runtime accepts for salvage drones on a wreck.
  declare({ service: "entity", method: "CmdMineRepeatedly", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ CmdGuard AND CmdUnanchor DO NOT EXIST ON THIS SERVER. They are real verbs
  // in the retail CLIENT and they read as entirely plausible siblings of the
  // four listed above — which is exactly why they are named here and refused BY
  // NAME in a test. `entity` has no Handle_CmdGuard or Handle_CmdUnanchor at
  // all, so allowlisting one would not even fail loudly: BaseService.callMethod
  // answers null for an unknown method, and the browser would get a cheerful
  // 200 for an order that was never given. Deny-by-default is what keeps that
  // from being buildable.
  //
  // ⚠ CmdAssist USED TO BE THE THIRD NAME IN THAT SENTENCE. EW-0496 gave it a
  // real Handle_CmdAssist (a live client called it, found nothing, and threw),
  // so the "no handler, silent 200" argument no longer applies to it — but it
  // stays OFF this allowlist and still refused by that same test. Assist points
  // a flight of drones at ANOTHER CHARACTER and leaves them following that
  // pilot's aggression indefinitely; that is a standing order with a fleet-mate
  // as its subject, and it does not belong on a surface whose whole design rule
  // is that a stray click cannot cost you drones. The refusal is now a choice
  // about scope, not a report that the server is missing a handler.
  //
  // ⚠ CmdAbandonDrone, CmdReconnectToDrones, CmdReturnHome and CmdSalvage DO
  // exist on `entity`. Through R101 they were DELIBERATELY ABSENT from the R25 UI
  // surface (a service-granular allowlist would have handed the browser
  // CmdAbandonDrone, which PERMANENTLY DISOWNS a player's drones — one stray click,
  // and a flight of drones becomes someone else's salvage). R102 plumbs all four
  // as Phase-4 BOUND WRITES off the entity bind (allowlisted below), reachable ONLY
  // via confirm-gated BFF POST routes — CmdAbandonDrone with an extra-explicit
  // confirm message. The R25 in-space UI still offers only launch, engage, mine
  // and recall; the destructive verbs stay behind a confirm gate, never a stray
  // click.
  //
  // --- R28: the skill queue ---------------------------------------------------
  //
  // skillMgr.SaveNewQueue(queue, activate=<bool>) is the retail in-session write
  // for the whole queue. It is the ONLY write here: adding a skill, removing
  // one and reordering are all "save this list", exactly as retail does it.
  //
  // ⚠ WHY THIS PAIR EXISTS AT ALL, GIVEN /skill-queue ALREADY DOES THIS.
  // The gateway's POST /skill-queue path runs SAVE_SKILL_QUEUE under
  // AUTHORIZATION_POLICIES.OFFLINE_COMPANION, and that policy requires the
  // character to be **offline** (characterCommandRuntime.authorizeInsideLane:
  // controlState === "offline" && online === false). A browser client that has
  // selected a character HOLDS A SESSION, so charService records a retail
  // session and the control state is `retail_client` — measured, not assumed.
  // The offline path is therefore structurally unreachable from a logged-in web
  // client; it is a companion-app surface for a character who is NOT playing.
  // A player looking at their own skill sheet in this client IS playing, so the
  // write has to be the retail one, on the live session, like every other panel.
  //
  // Both paths land in the SAME `skillQueueRuntime.saveQueue`, so the 11 public
  // refusal codes are identical — they simply arrive as CALL_REFUSED carrying
  // the bare code (these throwWrappedUserError sites pass no `info`/`notify`
  // prose, so readWrappedUserErrorRefusal falls through to the code) instead of
  // as a mapped command error.
  //
  // ⚠ NO READ PAIR IS LISTED. skillMgr.GetMySkillInfo / GetSkillQueue would
  // return the marshaled retail shapes; GET /skills below answers the same
  // authority (`skillQueueRuntime.getQueueSnapshot`) as plain JSON with the
  // names, groups and level thresholds already resolved, and needs no session.
  // One authority, read through the route that does not make the browser decode
  // a Rowset.
  //
  // ⚠ AbortTraining, InjectSkillpoints, ExtractSkills, PurchaseSkills,
  // ApplyFreeSkillPoints* and InjectSkillIntoBrain all exist on `skillMgr` and
  // are DELIBERATELY ABSENT. Every one of them spends something the player
  // cannot get back — ISK, an injector, an extractor, or unallocated SP that
  // can only be applied once. Pausing training is `SaveNewQueue([], ...)`, which
  // costs nothing and is reversible, so the page never needs AbortTraining.
  declare({ service: "skillMgr", method: "SaveNewQueue", kind: "mutation", scope: "character", paths: ["call"] }),
  //
  // --- R37 personal assets (READS ONLY) -------------------------------------
  //
  // "Where is my stuff, across the whole cluster." `charMgr` had ZERO pairs
  // before this goal, so these three are the entire charMgr surface the browser
  // can reach — and charMgr is a BIG service (character notes, public info,
  // clone/jump state, ...), which is exactly why the allowlist is pair-granular
  // rather than service-granular.
  //
  // The retail moniker is Moniker('charMgr', (charID, 10002)) — the global
  // ASSETS container — via MachoBindObject; ListStations and ListStationItems
  // dispatch on that bound object. charMgrService delegates all of it to
  // charMgrGlobalAssets.js, whose _parseBindContext REFUSES any containerID
  // that is not 10002, so this bind cannot be steered at another part of
  // charMgr even by a caller that tries.
  declare({ service: "charMgr", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  // ListStations() -> a CRowset of every station holding this character's
  // items, with an itemCount per station. This one call IS the feature; the
  // browser must never aggregate assets itself by walking containers.
  //
  // ⚠ It scopes off the SESSION (or the bound charID), never off an argument —
  // there is no way to ask it about somebody else's assets.
  declare({ service: "charMgr", method: "ListStations", kind: "read", scope: "character", paths: ["call","bound"] }),
  // ListStationItems(stationID) -> what is at ONE of those stations, as a list
  // of packedrows. Called only for a station the player has expanded, so the
  // panel does not fan out |stations| reads on first paint.
  declare({ service: "charMgr", method: "ListStationItems", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ charMgr.List / ListIncludingContainers / GetAssetWorth ARE DELIBERATELY
  // ABSENT. They sit beside the two above on the same bound object and each
  // would be a strictly WIDER read: List and ListIncludingContainers answer
  // every item the character owns anywhere in one payload (the latter walking
  // into every container), and GetAssetWorth prices the lot. The panel asks
  // "which stations, and what is at the one I opened", which the two listed
  // pairs answer exactly; nothing on screen needs a cluster-wide item dump or a
  // net-worth figure. Refused before dispatch, and a test names them.
  //
  // ⚠ NO MUTATOR IS REACHABLE HERE. The global-assets object is read-only by
  // construction — charMgrGlobalAssets.js implements no write at all — but the
  // charMgr SERVICE around it does have writes (character notes, for one), and
  // a service-granular allowlist would have handed them to the browser. None is
  // listed.
  //
  // Setting a destination from an asset location adds NO pair: the route is
  // solved in the browser from the static map graph and flown with the beyonce
  // pairs R5a already listed.
  //
  // --- R38 player-structure NAMES (ONE READ) --------------------------------
  //
  // A player-owned Upwell structure is RUNTIME data. It exists only in the game
  // store, never in the static SDE, so both of the BFF's name paths
  // (/api/names kind:"station" and /api/map/resolve/:id) are structurally blind
  // to it and a docked Astrahus rendered as "an unnamed place". This is the one
  // pair that closes that hole, and it is the ENTIRE structureDirectory surface
  // the browser can reach.
  //
  // GetStructureInfo(structureID) -> util.KeyVal. For a structure the caller's
  // corporation does NOT own it returns buildBasicStructureInfoPayload: exactly
  // eight public keys (typeID, structureID, upkeepState, wars, ownerID,
  // solarSystemID, itemName, inSpace). `itemName` is the whole point; the rest
  // is what retail's own menu prefetch carries, pinned against the golden log
  // by structureDirectoryParity.test.js. A structure that does not exist
  // returns null — an honest "no such thing", not an empty name.
  declare({ service: "structureDirectory", method: "GetStructureInfo", kind: "read", scope: "character", paths: ["call"] }),
  //
  // ⚠ structureDirectory.GetStructures IS DELIBERATELY ABSENT, and NOT because
  // it is wider in the usual sense — it is the natural BATCH form of the pair
  // above (a list of IDs in, a dict out, one round trip instead of N) and was
  // the obvious thing to list. It is absent because of a real asymmetry in
  // eve.js: Handle_GetStructureInfo branches on ownership and hands non-owners
  // the basic eight-key payload, while Handle_GetStructures calls
  // buildStructureInfoPayload for EVERY requested ID with no ownership check at
  // all — fuel expiry, reinforcement timers, vulnerability schedule and core
  // state for structures the caller has nothing to do with. Allowlisting it
  // would put a defender's operational calendar behind an unauthenticated-by-
  // ownership browser read. The per-structure call costs round trips; the BFF
  // pays that with a cap and a short-lived cache rather than widening this.
  // Reported as a server defect, not fixed here (game mechanics are off-limits
  // to this client).
  //
  // ⚠ At THIS batch (R38 reads) no structure mutator was reachable. The wider
  // service tree carries RenameStructure, BoardStructure, EjectFromStructure and
  // the deployment/anchoring verbs, none listed here. (structureDirectory
  // .SetStructureDescription is later allowlisted by the R93 WRITES batch —
  // confirm-gated + canManageStructure-guarded; see the R93 block below.)
  //
  // --- R56 character sheet (READS ONLY) -------------------------------------
  //
  // "Who is this character." Four MORE charMgr pairs beside the three R37 asset
  // reads above — all TOP-LEVEL (sm.RemoteSvc("charMgr"), no MachoBindObject) —
  // and every one is side-effect free. The BFF (/api/bridge/character-sheet)
  // issues each with NO ARGUMENT, so resolveCharacterInfo falls through to
  // session.characterID and the read is scoped to the logged-in character, the
  // same way the retail charactersheet window reads its own sheet.
  //
  // GetPublicInfo3() -> {type:"list", items:[util.KeyVal{characterName,
  // corporationID, allianceID, securityStatus, ...}]}. PUBLIC identity (name,
  // corp, alliance, security status) — the same data any character can see about
  // another, which is why the shape carries no private field.
  declare({ service: "charMgr", method: "GetPublicInfo3", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetCharacterDescription() -> a plain STRING (the bio). The simplest read on
  // the whole bridge: no marshaled wrapper, no id resolution.
  declare({ service: "charMgr", method: "GetCharacterDescription", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetHomeStation() -> util.KeyVal carrying the medical-clone home station
  // (stationID + a redundant name/type/system set). The browser resolves the
  // stationID through /api/names (R7d), never rendering the number.
  declare({ service: "charMgr", method: "GetHomeStation", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetCloneInfo() -> util.KeyVal{homeStationID, cloneStationID, clones(dict),
  // implants(dict of KeyVal{typeID, name, slot}), timeLastJump(long)}. The
  // implant typeIDs resolve to names through /api/names (R7d).
  declare({ service: "charMgr", method: "GetCloneInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ charMgr.GetPrivateInfo and charMgr.GetRecentShipKillsAndLosses are
  // DELIBERATELY ABSENT — left for a later goal, so the char-sheet batch stays
  // "who / home / clones". GetPrivateInfo carries balance + create date +
  // bloodline/race/ancestry (none of which has a name path), and the kills read
  // is a whole killmail surface of its own. charMgr's WRITES (character notes,
  // SetActiveShip, ...) remain absent for the same pair-granular reason the R37
  // block spells out; the refusal sweep in
  // server/tests/webGatewayServiceCall.test.js names GetPrivateInfo,
  // GetRecentShipKillsAndLosses and charMgr.MachoResolveObject to keep this a
  // fact. (charMgr.GetPublicInfo — the non-"3" sibling — WAS in that refusal
  // sweep; the R58 plumbing batch below allowlists it, so it moved to the pairs
  // list.)
  //
  // --- R57 plumbing sweep: top-level READS (fittings / kill rights / LP) -----
  //
  // The operator asked for these API calls PLUMBED (reachable + decodable) so
  // the UI is easy to build later; this batch adds NO UI, only the pipe. Every
  // pair below is a plain TOP-LEVEL read scoped server-side off the docked
  // session, side-effect free, with an existing Handle_* — no new handler is
  // added, and each mutating sibling on these services stays refused.
  //
  // charFittingMgr.GetFittings() -> {type:"dict", entries:[[fittingID,
  // util.KeyVal{name, description, shipTypeID, fitData(list of {type:"tuple",
  // items:[typeID, flagID, quantity]}), savedDate(long), ownerID}], ...]}. The
  // saved FITTING LIBRARY — distinct from the active-ship fit R12 reads. This is
  // the CHARACTER service (super("charFittingMgr")); corpFittingMgr and
  // allianceFittingMgr are DISTINCT services and are NOT listed. The handler
  // resolves the owner from the session (OWNER_SCOPE.CHARACTER,
  // assertSessionCanAccessOwner), so a browser cannot read another owner's
  // library. An empty library ({type:"dict", entries:[]}) is a REAL "no saved
  // fittings" answer, not a bug.
  //
  // R91 Phase-3 top-level WRITES — fittings (W-FIT, char side). SaveManyFittings
  // (bulk import), UpdateNameAndDescription (rename/redescribe), and the two
  // destructive deletes (DeleteFitting / DeleteManyFittings). Every one is
  // confirm-gated at the BFF; the deletes are reachable + confirm-gated but never
  // fired live in the plumbing pass. ⚠ ARG-INJECTION — GUARDED: every write
  // resolves the ownerID (resolveRequestedOwnerID) and then
  // assertSessionCanMutateOwner(session, ownerID, CHARACTER) BEFORE any store
  // mutation, so a caller-supplied foreign ownerID is a permission throw, never a
  // foreign mutation. SaveFitting / UpdateFitting (the singular siblings) stay
  // absent — the panel drives the bulk/rename/delete set only.
  declare({ service: "charFittingMgr", method: "GetFittings", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "charFittingMgr", method: "SaveManyFittings", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "charFittingMgr", method: "DeleteFitting", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "charFittingMgr", method: "DeleteManyFittings", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "charFittingMgr", method: "UpdateNameAndDescription", kind: "mutation", scope: "character", paths: ["call"] }),
  // bountyProxy.GetMyKillRights() -> {type:"list", items:[util.KeyVal{
  // killRightID, fromID, toID, expiryTime(long FILETIME), price(int|null),
  // restrictedTo(int|null)}]}. The kill rights this character HOLDS
  // (killRightState.listMyKillRights(session.characterID)) — a plain top-level
  // read scoped to the session, no args. fromID/toID/restrictedTo are entity ids
  // the browser resolves to names (R7d), never rendered as numbers. Every
  // mutating bountyProxy sibling (AddToBounty, SellKillRight, ActivateKillRight,
  // the transfer paths) stays refused. An empty list is a REAL "no kill rights"
  // answer. bountyProxy has no MachoBindObject — top-level only.
  declare({ service: "bountyProxy", method: "GetMyKillRights", kind: "read", scope: "character", paths: ["call"] }),
  // R57 LP store READS. LPSvc is already reached top-level for R6's
  // GetAllMyCharacterWalletLPBalances (proven live), so these three ride the
  // same seam. LPSvc does define MachoBindObject (a corp-scoped bound path), but
  // the character reads here are top-level and session-scoped exactly like the
  // R6 balances read; the bound path is not exercised.
  //
  // GetLPsForCharacter() -> {type:"list", items:[{type:"list", items:[
  // issuerCorpID, loyaltyPoints]}, ...]}. The character's per-issuer LP balances
  // as a list of [corpID, amount] pairs (getCharacterWalletLPBalances(
  // session.characterID)) — the SAME data as the R6 CRowset balances read but in
  // the retail LP-store list shape. issuerCorpID resolves to a name (R7d).
  declare({ service: "LPSvc", method: "GetLPsForCharacter", kind: "read", scope: "character", paths: ["call"] }),
  // GetLPExchangeRates() -> {type:"list", items:[]} and
  // GetAvailableOffersFromCorp() -> {type:"list", items:[]}. The LP-store
  // exchange-rate table and the offers a corp publishes for LP. Both are
  // currently EMPTY-BY-DESIGN in this world (the handlers return buildList([])
  // with no seed data); an empty list is a legitimate "no offers / no rates yet"
  // state, not a bridge bug — the plumbing is here for when data lands. The
  // mutating sibling TakeOffer (spends LP + ISK) stays refused.
  declare({ service: "LPSvc", method: "GetLPExchangeRates", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "GetAvailableOffersFromCorp", kind: "read", scope: "character", paths: ["call"] }),
  // --- R58 plumbing sweep: charMgr social/profile READS (no UI) -------------
  //
  // Second batch of the operator's plumbing sweep — the reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // Eleven MORE charMgr pairs beside the three R37 asset reads and the four R56
  // char-sheet reads above — every one a plain TOP-LEVEL read (sm.RemoteSvc
  // "charMgr", no MachoBindObject; the R37 global-assets bind stays the ONLY
  // bound charMgr path), each with an existing Handle_* (no new handler is
  // added), and each mutating sibling on the service (AddContact / DeleteContacts
  // / BlockOwners, the note writers Add/Edit/Remove OwnerNote + SetNote, the
  // label editors, SetActivityStatus, SetCharacterDescription, ...) stays refused
  // before dispatch. Every read is scoped off the SESSION — resolveCharacterInfo
  // / sessionCharacterID fall through to session.characterID — and the BFF issues
  // each so scoped, so a browser cannot point one at another character.
  //
  // GetPublicInfo() -> util.KeyVal (the OLDER public-info shape; GetPublicInfo3
  // above wraps this same KeyVal in a list). Public identity fields.
  declare({ service: "charMgr", method: "GetPublicInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetHomeStationRow() -> util.KeyVal. The retail StarMap reads the home station
  // as a "row"; the handler delegates to GetHomeStation (the same KeyVal payload
  // GetHomeStation returns above), so the stationID resolves via /api/names (R7d).
  declare({ service: "charMgr", method: "GetHomeStationRow", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetCharacterCreationDate() -> {type:"long"} FILETIME — the bigint-safe path.
  declare({ service: "charMgr", method: "GetCharacterCreationDate", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetSettingsInfo() -> [<py2 codeobject buffer>, 0]: a marshaled tuple carrying
  // an opaque client-settings codeobject. The plumbing carries the bytes; no
  // decode of the codeobject is attempted (it is a client-side artifact, not data).
  declare({ service: "charMgr", method: "GetSettingsInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetContactList() -> util.KeyVal{addresses: Rowset, blocked: Rowset}: the
  // personal contacts / watchlist / blocked owners. Contact + blocked-owner IDs
  // stay as data for later name resolution (R7d), never forced into a label here.
  // Empty for Farmer (no contacts) is a legitimate empty state, not a bug.
  declare({ service: "charMgr", method: "GetContactList", kind: "read", scope: "character", paths: ["call","bound"] }),
  // The character NOTES cluster. GetOwnerNoteLabels() -> Rowset[noteID, label]
  // (the note/folder index; the handler lazily seeds a default "S:Folders" note
  // so this is never empty). GetOwnerNote(noteID) -> list[util.KeyVal{noteID,
  // label, note}] (one owner note; the empty payload when the id is unknown).
  // GetNote(itemID) -> a bare STRING (a note the character keeps ABOUT an entity;
  // "" when none). The note WRITERS (Add/Edit/Remove OwnerNote, SetNote) stay
  // refused; only these three reads are listed.
  declare({ service: "charMgr", method: "GetOwnerNoteLabels", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "GetOwnerNote", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "GetNote", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetPaperdollState() -> an INT (0..4, the recustomization state).
  // GetCohortsForCharacter() -> {type:"list", items:[]} — an empty-by-design stub
  // in this world (the handler always returns buildList([])); a legitimate empty
  // state, plumbing here for when cohort data lands.
  declare({ service: "charMgr", method: "GetPaperdollState", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "GetCohortsForCharacter", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetPrivateInfoOnCorpChange() -> a CachedMethodCallResult wrapping
  // util.KeyVal{corporationID, corporationDateTime(long)} — the corp the character
  // is in and when they joined. ⚠ THE KeyVal IS NESTED inside the cache wrapper's
  // substream (args[1].value), not at the top level; the decoder unwraps it.
  // corporationID resolves to a name (R7d). The cache-registration the handler
  // performs is versioning bookkeeping, not a game-state write (same as the
  // already-allowlisted map.GetStationInfo CachedMethodCallResult).
  declare({ service: "charMgr", method: "GetPrivateInfoOnCorpChange", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  // ⚠ charMgr.GetRecentShipKillsAndLosses is DELIBERATELY LEFT UNWIRED. The
  // handler EXISTS (charMgrService.js:559) but is a whole killmail surface of its
  // own reserved for a later goal (the R56 note above marks it absent); this
  // batch honours that reservation. charMgr.GetPrivateInfo (balance + create date
  // + bloodline/race/ancestry, none with a name path) also stays absent. The
  // refusal sweep in webGatewayServiceCall.test.js names both, plus
  // MachoResolveObject.
  // --- R59 plumbing sweep: comms READS — mail aux / notifications / calendar --
  //
  // Third batch of the operator's plumbing sweep — the reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // Eleven read-only pairs across four services, every one a plain TOP-LEVEL read
  // (machoNet binds each as ["<svc>", null] — unbound; no MachoBindObject), each
  // with an existing Handle_* (no new handler is added), and each mutating sibling
  // on these services stays refused before dispatch.
  //
  //   MAIL AUX. mailMgr's mailbox reads (SyncMail/GetMailHeaders/GetBody) are
  // already allowlisted in the R17 block above; these are the labels + mailing
  // lists that hang beside them.
  // mailMgr.GetLabels() -> {type:"dict", entries:[[labelID, util.KeyVal{id, name,
  //   color}], ...]}: the character's mail labels/folders, keyed by labelID.
  //   Session-scoped (resolveSessionCharacterID). The label WRITERS
  //   (CreateLabel/EditLabel/DeleteLabel/AssignLabels/RemoveLabels) stay refused.
  declare({ service: "mailMgr", method: "GetLabels", kind: "read", scope: "character", paths: ["call"] }),
  // mailingListsMgr is a DISTINCT service from mailMgr. All four reads scope off
  // the session character; the WRITERS (Create/Join/Leave/Delete/KickMembers/the
  // SetMembers* + SetDefaultAccess/SetEntitiesAccess editors) stay refused.
  // GetJoinedLists() -> {type:"dict", entries:[[listID, util.KeyVal{id, name,
  //   displayName, isMuted, isOperator, isOwner}], ...]}: the mailing lists this
  //   character has joined. Empty ({type:"dict", entries:[]}) for a character in
  //   no lists (Farmer) is a REAL empty state, not a bug.
  declare({ service: "mailingListsMgr", method: "GetJoinedLists", kind: "read", scope: "character", paths: ["call"] }),
  // GetInfo(listID) -> util.KeyVal{id, name, displayName, isMuted, isOperator,
  //   isOwner} | null. One list's summary; null for an unknown listID (the
  //   builder returns null when the summary is absent) — a legitimate "no such
  //   list" answer. listID is a mailing-list entity id kept as data (R7d).
  declare({ service: "mailingListsMgr", method: "GetInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetMembers(listID) -> {type:"dict", entries:[[memberID, accessLevel(int)],
  //   ...]}: the roster of a list as memberID -> access level. memberID stays a
  //   numeric entity id for later name resolution (R7d). Empty dict for an
  //   unknown/empty list is legitimate.
  declare({ service: "mailingListsMgr", method: "GetMembers", kind: "read", scope: "character", paths: ["call"] }),
  // GetSettings(listID) -> util.KeyVal{defaultAccess, defaultMemberAccess, cost,
  //   access:{type:"dict", entries:[[entityID, accessLevel], ...]}} | null. The
  //   list's access settings; null for an unknown list. entityIDs kept as data.
  declare({ service: "mailingListsMgr", method: "GetSettings", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   NOTIFICATIONS. notificationMgr's three reads, all session-scoped
  // (getSessionCharacterID; characterID<=0 short-circuits to []). Each returns a
  // BARE JSON ARRAY of util.KeyVal notification DTOs {notificationID, typeID,
  // senderID, receiverID, processed(bool), created(long FILETIME), data} — NOT a
  // list wrapper (the handler returns the mapped array directly). senderID is an
  // entity id kept as data (R7d); the `data` payload is a per-type marshaled
  // dict/list carried through untouched. An empty array [] for a character with
  // no notifications (Farmer) is a REAL empty state. The notification WRITERS
  // (MarkGroupAsProcessed/MarkAllAsProcessed/MarkAsProcessed and the Delete* +
  // LogNotificationInteraction siblings) stay refused.
  // GetAllNotifications([fromID]) — every notification, optionally after fromID.
  declare({ service: "notificationMgr", method: "GetAllNotifications", kind: "read", scope: "character", paths: ["call"] }),
  // GetByGroupID(groupID) — the notifications in one group.
  declare({ service: "notificationMgr", method: "GetByGroupID", kind: "read", scope: "character", paths: ["call"] }),
  // GetUnprocessed() — the unread/unprocessed subset (no args).
  declare({ service: "notificationMgr", method: "GetUnprocessed", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   CALENDAR. Two services. calendarMgr is a plain BaseService; calendarProxy
  // is ALSO a plain BaseService (extends baseService, super("calendarProxy"),
  // machoNet-bound ["calendarProxy", null] — top-level/unbound). ⚠ The sweep brief
  // flagged calendarProxy as a possible retail ProxySvc; in eve.js it is NOT — it
  // answers plain top-level /call exactly like calendarMgr, so it is wired here
  // (confirmed live). The event/response WRITERS on calendarMgr (Create*Event /
  // EditPersonalEvent / DeleteEvent / SendEventResponse / UpdateEventParticipants)
  // stay refused.
  // calendarMgr.GetResponsesForCharacter() -> {type:"list", items:[util.KeyVal{
  //   eventID, status(int)}, ...]}: this character's event responses. Empty list
  //   for a character with no invitations (Farmer) is a REAL empty state.
  declare({ service: "calendarMgr", method: "GetResponsesForCharacter", kind: "read", scope: "character", paths: ["call"] }),
  // calendarMgr.GetResponsesToEvent(eventID[, ownerID]) -> {type:"list", items:[
  //   util.KeyVal{characterID, status(int)}, ...]}: the responses TO one event.
  //   characterID kept as data (R7d). Empty for an unknown event is legitimate.
  declare({ service: "calendarMgr", method: "GetResponsesToEvent", kind: "read", scope: "character", paths: ["call"] }),
  // calendarProxy.GetEventList(month, year) -> [ {type:"list", items:[util.KeyVal{
  //   eventID, ownerID, eventDateTime(long), eventDuration, eventTitle,
  //   importance, dateModified(long), isDeleted, flag, autoEventType}, ...]},
  //   null, null ]: a 3-tuple whose first element is the month's events. ownerID
  //   kept as data (R7d). Empty events list for a month with none is legitimate.
  declare({ service: "calendarProxy", method: "GetEventList", kind: "read", scope: "character", paths: ["call"] }),
  // calendarProxy.GetEventDetails(eventID, ownerID) -> util.KeyVal{eventText,
  //   creatorID}: one event's body text + creator. creatorID kept as data (R7d).
  declare({ service: "calendarProxy", method: "GetEventDetails", kind: "read", scope: "character", paths: ["call"] }),
  // --- R60 plumbing sweep: lookup / presence / social READS (no UI) -----------
  //
  // Fourth batch of the operator's plumbing sweep — the reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // Fourteen read-only pairs across four services, every one a plain TOP-LEVEL
  // read (each service `extends BaseService` with a plain `super("<name>")` and
  // NO MachoBindObject — confirmed unbound), each with an existing Handle_* (no
  // new handler is added), and each mutating sibling on these services stays
  // refused before dispatch.
  //
  //   LOOKUP. lookupSvc is the retail name/id SEARCH service (sm.RemoteSvc
  // "lookupSvc"). ⚠ THESE TAKE A QUERY ARG — a zero-arg call answers nothing
  // useful. The retail signatures (captured from ClientCodeGrabber) are
  // Lookup*(searchStr, exact) read POSITIONALLY by the handler: args[0] is the
  // search string, args[1] the exact-match flag (0 = PARTIAL_TERMS, the default;
  // 1..3 = exact variants). LookupKnownLocationsByGroup is the one exception —
  // its signature is (groupID, searchStr[, exact]). The BFF forwards the query +
  // flag; a too-short/empty query legitimately returns an EMPTY list (the search
  // filter drops everything), which is a real "no matches" answer, not a bug.
  // Every result is a buildList of util.KeyVal rows (or a bare-id list); the
  // rows carry entity ids the browser resolves to names (R7d), never rendered as
  // numbers. lookupSvc has NO mutating surface — it is a pure read service — so
  // the refusal here is just "only the nine listed methods".
  //
  // LookupCharacters(search, exact) -> buildList[util.KeyVal{characterID,
  //   characterName, ownerID, ownerName, typeID, groupID, corporationID,
  //   allianceID}]. Player-character search. LookupEvePlayerCharacters delegates
  //   to the same handler (same shape).
  declare({ service: "lookupSvc", method: "LookupCharacters", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "lookupSvc", method: "LookupEvePlayerCharacters", kind: "read", scope: "character", paths: ["call"] }),
  // LookupCorporations(search, exact) -> buildList[util.KeyVal{corporationID,
  //   corporationName, ownerID, ownerName, typeID, groupID, tickerName,
  //   factionID, isNPC}].
  declare({ service: "lookupSvc", method: "LookupCorporations", kind: "read", scope: "character", paths: ["call"] }),
  // LookupFactions(search, exact) -> buildList[util.KeyVal{factionID, factionName,
  //   ownerID, ownerName, typeID, groupID}].
  declare({ service: "lookupSvc", method: "LookupFactions", kind: "read", scope: "character", paths: ["call"] }),
  // The three OWNER searches, all -> buildList[util.KeyVal{ownerID, ownerName,
  //   typeID, groupID, gender, + characterID/corporationID/allianceID/factionID/
  //   tickerName/isNPC where present}]. LookupOwners spans characters + corps +
  //   alliances + factions; LookupPCOwners excludes NPC corps (player-owned only);
  //   LookupNoneNPCAccountOwners is characters + non-NPC corps.
  declare({ service: "lookupSvc", method: "LookupOwners", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "lookupSvc", method: "LookupPCOwners", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "lookupSvc", method: "LookupNoneNPCAccountOwners", kind: "read", scope: "character", paths: ["call"] }),
  // LookupKnownLocationsByGroup(groupID, search[, exact]) -> buildList[util.KeyVal{
  //   itemID, itemName, typeID, groupID, solarSystemID, constellationID,
  //   regionID}]. Location search scoped by a groupID (5 solar system, 15 station,
  //   9 asteroid belt, 3 region, 4 constellation, ...). Delegates to
  //   Handle_LookupLocationsByGroup.
  declare({ service: "lookupSvc", method: "LookupKnownLocationsByGroup", kind: "read", scope: "character", paths: ["call"] }),
  // LookupWarableCorporationsOrAlliances(search, exact) -> buildList[util.KeyVal{
  //   ownerID, ownerName, typeID, warPermit}]. Owners a war can be declared
  //   against; scoped to the corporation/alliance runtime registry.
  declare({ service: "lookupSvc", method: "LookupWarableCorporationsOrAlliances", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   PRESENCE. onlineStatus is the contact-online service (a plain BaseService,
  // super("onlineStatus"), no bind). All three reads scope off the SESSION
  // observer (getSessionCharacterID); no argument points them at another
  // observer. There is NO mutating sibling on this service.
  // GetOnlineStatus(targetID) -> a BARE BOOLEAN (is that character online, from
  //   this observer's view). targetID from the query; 0/absent answers false.
  declare({ service: "onlineStatus", method: "GetOnlineStatus", kind: "read", scope: "character", paths: ["call"] }),
  // GetInitialState() -> a Rowset[contactID, online] — the observer's whole
  //   contact-presence snapshot (arg-less). Empty for a character with no
  //   contacts (Farmer) is a REAL empty state.
  declare({ service: "onlineStatus", method: "GetInitialState", kind: "read", scope: "character", paths: ["call"] }),
  // Prime() -> ⚠ NOT a void/no-op here: Handle_Prime delegates to
  //   Handle_GetInitialState, so it returns the SAME Rowset[contactID, online].
  //   It is a real call (the retail client primes presence on login); wired for
  //   completeness, and the decoder treats it identically to GetInitialState.
  declare({ service: "onlineStatus", method: "Prime", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   SOCIAL. LSC.GetChannels was listed here until EveJS 0.12.8 removed the
  //   browser chat gateway; both LSC pairs left the web bridge contract with it.
  // account.GetDefaultContactCost() -> ⚠ returns null in this world (the handler
  //   is a `return null` stub — the CSPA contact charge is not modelled). A
  //   legitimate "no default cost" answer, not a bridge bug; the plumbing lands
  //   for when the value exists. account is already reached top-level (R6/R50/R54
  //   reads); its mutating siblings (SetContactCost, GiveCash, the transfers)
  //   stay refused.
  declare({ service: "account", method: "GetDefaultContactCost", kind: "read", scope: "character", paths: ["call"] }),
  // --- R61 plumbing sweep: corp READS — corpmgr / corp LP (no UI) -------------
  //
  // Fifth batch of the operator's plumbing sweep — the reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // Eleven read-only pairs across three services, every one a plain TOP-LEVEL
  // read (machoNet binds corpmgr ["corpmgr", null] unbound, and LPSvc /
  // LPStoreMgr as ["<svc>", "station"] SESSION services reached by plain /call —
  // NOT a MachoBindObject two-step), each with an existing Handle_* (no new
  // handler is added), and each mutating sibling on these services stays refused
  // before dispatch.
  //
  // ⚠ corpmgr is the TOP-LEVEL corp service and is DISTINCT from corpRegistry —
  // the BOUND per-corp registry (eveMoniker.GetCorpRegistry) whose reads are a
  // later bound batch. Only corpmgr is listed here. corpmgr has no mutating
  // surface of its own (it is corp-info + corp-asset reads); the refusal here is
  // just "only the nine listed methods".
  //
  // GetPublicInfo(corporationID) -> util.KeyVal{corporationID, corporationName,
  //   ticker, ceoID, allianceID, warFactionID, description, taxRate, memberCount,
  //   isRecruiting, shape*/color*/typeface, ...}. Public corp identity. The corp/
  //   ceo/alliance ids resolve to names (R7d). Defaults to the session corp when
  //   the BFF passes no id.
  declare({ service: "corpmgr", method: "GetPublicInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetCorporations(corporationID) -> a SINGLE util.Row over the 51-column
  //   CORPORATION_ROW_HEADER (not a rowset — one row for the requested corp).
  declare({ service: "corpmgr", method: "GetCorporations", kind: "read", scope: "character", paths: ["call"] }),
  // GetCorporationIDForCharacter(charID) -> a BARE INT (the character's corp id).
  //   charID from the BFF (defaults to the session character); the id stays data.
  declare({ service: "corpmgr", method: "GetCorporationIDForCharacter", kind: "read", scope: "character", paths: ["call"] }),
  // GetAggressionSettings(corporationID) -> a named object
  //   crimewatch.corp_aggression.settings.AggressionSettings whose bare dict args
  //   carry {_enableAfter, _disableAfter} — each a {type:"long"} FILETIME or null
  //   (the friendly-fire schedule). GetAggressionSettingsForCorps([corpIDs]) ->
  //   {type:"dict", entries:[[corpID, AggressionSettings], ...]} — the same
  //   payload keyed per corp. Read-only; the RegisterNew* writers live on the
  //   BOUND corpRegistry (not here) and stay refused.
  declare({ service: "corpmgr", method: "GetAggressionSettings", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpmgr", method: "GetAggressionSettingsForCorps", kind: "read", scope: "character", paths: ["call"] }),
  // AuditMember(memberID, fromDate, toDate, rowsPerPage) -> [eventCRowset,
  //   roleHistoryCRowset]: a 2-tuple of CRowsets (member event log +
  //   role-change history) for one member. ⚠ ACCESS-GATED: the handler returns
  //   the EMPTY pair unless the session has the corp DIRECTOR or AUDITOR role —
  //   a legitimate "no audit access / no events" answer, not a bridge bug. The
  //   memberID / char ids in the rows stay data (R7d); the changeTime/eventDateTime
  //   FILETIMEs are bigint-safe.
  declare({ service: "corpmgr", method: "AuditMember", kind: "read", scope: "character", paths: ["call"] }),
  // ⚠ THE TWO ASSET-INVENTORY READS WRAP A CRowset IN A CachedMethodCallResult —
  // the browser unwraps BOTH layers (the cache wrapper's substream member, then
  // the objectex2 CRowset whose rows live on `list`, exactly as R37 personalAssets
  // and R55 GetStandingCompositions do — the decoder reuses unwrapCachedResult +
  // readRowField, not a hand-rolled path). The cache-registration the handler
  // performs is versioning bookkeeping, not a game-state write (same as the
  // already-allowlisted map.GetStationInfo / charMgr.GetPrivateInfoOnCorpChange
  // CachedMethodCallResults).
  //
  // GetAssetInventory(corporationID, which) -> CachedMethodCallResult wrapping a
  //   CRowset of the corp's asset LOCATIONS for a bucket (`which`: offices /
  //   impounded / property / deliveries / capsuleerdeliveries / assetwraps;
  //   default offices). Rows: name-keyed packedrows [locationID, solarsystemID,
  //   typeID] (deliveries buckets add itemCount). ⚠ Farmer's player corp
  //   98000001 may have SPARSE corp assets — an empty CRowset is a legitimate
  //   "no corp assets in this bucket" state, not a bug. location/type ids stay
  //   data (R7d); locationID is int64 (bigint-safe).
  declare({ service: "corpmgr", method: "GetAssetInventory", kind: "read", scope: "character", paths: ["call"] }),
  // GetAssetInventoryForLocation(corporationID, locationID, which) ->
  //   CachedMethodCallResult wrapping a CRowset of the ITEMS at one location.
  //   Rows: name-keyed packedrows [itemID, typeID, ownerID, locationID, flagID,
  //   quantity, groupID, categoryID, customInfo, stacksize, singleton]. ⚠ quantity
  //   is -1 for an assembled singleton (the retail convention), so a UI reads
  //   stacksize/singleton, not the raw quantity. itemID/locationID are int64.
  declare({ service: "corpmgr", method: "GetAssetInventoryForLocation", kind: "read", scope: "character", paths: ["call"] }),
  // SearchAssets(which, categoryID, groupID, typeID, minimumQuantity) ->
  //   CachedMethodCallResult wrapping a CRowset of matching LOCATIONS (rows carry
  //   just [locationID]). ⚠ corporationID comes from the SESSION, not args — the
  //   filter tuple is (bucket + category/group/type/minimumQuantity). An empty
  //   result for a filter that matches nothing is legitimate.
  declare({ service: "corpmgr", method: "SearchAssets", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   CORP LP. Two reads on two distinct services.
  // LPSvc.GetAllMyCorporationWalletLPBalances() -> a CRowset[issuerCorpID,
  //   loyaltyPoints] — the CORP's per-issuer LP balances (the SESSION corp scope;
  //   getCorporationWalletLPBalances(session.corporationID)). The exact sibling of
  //   the already-allowlisted GetAllMyCharacterWalletLPBalances (R6), same CRowset
  //   shape, corp side. issuerCorpID resolves to a name (R7d); loyaltyPoints stays
  //   bigint-safe. Empty for a corp with no LP is a REAL empty state. The LP
  //   TRANSFER writers (TransferLPFromMyWalletToOtherCorp / …CorpWallet… /
  //   ExchangeConcordLP) stay refused.
  declare({ service: "LPSvc", method: "GetAllMyCorporationWalletLPBalances", kind: "read", scope: "character", paths: ["call"] }),
  // LPStoreMgr.GetAvailableOffersFromCorp(corpID) -> {type:"list", items:[
  //   util.KeyVal{typeID, iskCost, akCost, reqItems(list of [typeID, qty]), offerID,
  //   qty, requiredStandings, corpID, lootItems, lpCost}, ...]}: the LP-store offers
  //   a corp publishes. ⚠ LPStoreMgr is a DISTINCT service from LPSvc
  //   (evermarks/lpStoreMgrService.js, super("LPStoreMgr")); machoNet lists it as a
  //   station SESSION service and ensureStructureLoyaltyStoreAccess is a no-op for a
  //   plain station dock (only a player STRUCTURE without the loyalty-store service
  //   refuses), so the docked read succeeds. corpID defaults to the Heraldry corp
  //   (emblem offers) when the BFF passes none. typeIDs stay data (R7d); costs are
  //   bigint-safe. The TakeOfferForCharacter / TakeOfferForCorporation writers
  //   (spend LP + ISK) stay refused.
  declare({ service: "LPStoreMgr", method: "GetAvailableOffersFromCorp", kind: "read", scope: "character", paths: ["call"] }),
  // --- R62 plumbing sweep: trading READS — market corp/PLEX + contract ------
  //
  // Sixth batch of the operator's plumbing sweep — the reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // Fourteen read-only pairs across TWO already-established TOP-LEVEL ProxySvc
  // services (marketProxy + contractProxy — no MachoBindObject on either, proven
  // by the R16/R17 pairs above), each grep-confirmed to have an existing
  // Handle_* and each mutating sibling on these services staying refused.
  //
  // ⚠ THIS BATCH REVERSES A DELIBERATE R16/R17 READ EXCLUSION. The R16 block
  // above marked GetCorporationOrders / CorpGetTransactions and the ENTIRE PLEX
  // surface "deliberately absent", and R17 marked GetMyBids "nothing to
  // allowlist". Those exclusions were slice control, not a security property —
  // the operator's plumbing sweep now wants the READS reachable. This R62 batch
  // adds only READS: the market WRITES PlacePlexSellOrder / ModifyPlexCharOrder
  // (PLEX real-money-adjacent) and BuyMultipleItems (batch instant-buy) are NOT
  // here — they land in the R106 FINANCIAL batch above (BFF confirm-gated, never
  // fired live). Every contract mutator stays refused.
  //
  //   MARKET corp orders + transactions. Both session-scoped to the SESSION corp
  // (corpid), daemon-backed (marketDaemonClient), so a daemon outage throws
  // MarketUnavailable — the corp siblings of the already-allowlisted GetCharOrders
  // / CharGetTransactions.
  // GetCorporationOrders() -> CachedMethodCallResult wrapping the owner-orders
  //   Rowset (util.Row lines over OWNER_ORDER_HEADER — the SAME shape GetCharOrders
  //   answers, decoded by the same decodeOwnOrders path). Scoped to session.corpid;
  //   no owner argument. Empty for a corp with no open orders is a REAL state.
  declare({ service: "marketProxy", method: "GetCorporationOrders", kind: "read", scope: "character", paths: ["call"] }),
  // CorpGetTransactions(fromDate, accountKey) -> CachedMethodCallResult wrapping a
  //   list<util.KeyVal> of transactions (⚠ CACHED — unlike CharGetTransactions,
  //   which answers a BARE list). Session-scoped corpid; args read POSITIONALLY:
  //   args[0]=fromDate (0 = everything the server keeps), args[1]=accountKey (null
  //   = any division). ⚠ bigint ISK amounts — price/transactionID stay bigint-safe.
  declare({ service: "marketProxy", method: "CorpGetTransactions", kind: "read", scope: "character", paths: ["call"] }),
  //   PLEX reads. PLEX (typeID 44992) trades on the region market like any type,
  // but through a dedicated service path; all reads are session-scoped to the
  // SESSION region (regionid) or take no argument, and the daemon-backed ones
  // throw MarketUnavailable on outage. None takes an owner/location argument.
  // GetPlexOrders() -> CachedMethodCallResult wrapping the 2-tuple [sellsRowset,
  //   buysRowset] (blue.DBRow lines over ORDER_HEADER — the SAME shape GetOrders
  //   answers, decoded by the same decodeOrderBook path). Session region scope.
  declare({ service: "marketProxy", method: "GetPlexOrders", kind: "read", scope: "character", paths: ["call"] }),
  // GetPlexBest() -> CachedMethodCallResult wrapping a dict keyed by typeID ->
  //   util.KeyVal{price, volRemaining, typeID, stationID}: the best PLEX ask in the
  //   session region (the daemon's GetRegionBest filtered to PLEX). price is
  //   bigint-safe; stationID/typeID stay data (R7d).
  declare({ service: "marketProxy", method: "GetPlexBest", kind: "read", scope: "character", paths: ["call"] }),
  // The PLEX daily price history (low/high/avg + traded volume), THREE ways — the
  // PLEX equivalents of GetOldPriceHistory / GetNewPriceHistory. None is cached
  // and none takes an argument.
  // GetPlexHistory() -> a plain dict keyed by PLEX typeID -> [oldHistoryRowset,
  //   newHistoryRowset] (the whole split history for PLEX).
  declare({ service: "marketProxy", method: "GetPlexHistory", kind: "read", scope: "character", paths: ["call"] }),
  // GetPlexOldPriceHistory() / GetPlexNewPriceHistory() -> a single history Rowset
  //   (blue.DBRow over HISTORY_HEADER: historyDate(FILETIME long)/lowPrice/highPrice/
  //   avgPrice/volume/orders) — the "old" (all but the latest day) and "new" (the
  //   latest day) halves the retail price graph draws, decoded by the same
  //   decodePriceHistory path. Prices bigint-safe; historyDate a bigint FILETIME.
  declare({ service: "marketProxy", method: "GetPlexOldPriceHistory", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "marketProxy", method: "GetPlexNewPriceHistory", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   CONTRACT my-bids / escrow / items. All on contractProxy (the LIVE service —
  // contractMgr is the dead stub, see the R17 note above), each session-scoped;
  // every contract MUTATOR (Accept/Complete/Create/Delete*/PlaceBid/SplitStack/…)
  // stays refused. Contract data uses buildKeyVal (list rows) vs buildPackedRow
  // (detail/inventory rows), so rows are read through readRowField (R32); FILETIMEs
  // and large IDs arrive as bare decimal strings on the bigint-tolerant path.
  //
  // ⚠ GetMyContractEscrow IS NOT marketProxy.GetCharEscrow. It is a DIFFERENT
  // call on a DIFFERENT service: this is CONTRACT escrow (ISK + item count locked
  // behind the character's own outstanding contracts, contractRuntime.
  // getMyContractEscrow), NOT market-order escrow. It has nothing to do with the
  // known-failing webGatewayMarket/GetCharEscrow test, which is untouched.
  // GetMyContractEscrow() -> util.KeyVal{iskEscrow, itemsEscrow}. Session-scoped
  //   (issuer is the session char, or the session corp when forCorp). Empty (0/0)
  //   for a character issuing no contracts is a REAL state.
  declare({ service: "contractProxy", method: "GetMyContractEscrow", kind: "read", scope: "character", paths: ["call"] }),
  // GetMyBids() -> an EMPTY contract bundle ({contracts:[], items:{}}) — the
  //   auction/bid surface is a SERVER STUB (no bidding modelled; PlaceBid ->
  //   null). Wired for completeness; the empty bundle is the legitimate answer.
  declare({ service: "contractProxy", method: "GetMyBids", kind: "read", scope: "character", paths: ["call"] }),
  // NumOutstandingContracts() -> util.KeyVal{nonCorpForMyChar, myCorpTotal,
  //   nonCorpForMyCorp, myCharTotal}: the outstanding-contract counts (personal +
  //   corp) behind the panel headline. Session-scoped, no argument.
  declare({ service: "contractProxy", method: "NumOutstandingContracts", kind: "read", scope: "character", paths: ["call"] }),
  // The contract ITEM-SOURCE reads — what a player can PUT ON a contract, read
  // from their own hangar/containers. Each is ownership-gated: a container/location
  // that is not the session owner's answers empty (canReadContractContainer /
  // the HANGAR-flag scope), so no argument points one at another owner's items.
  // GetItemsInContainer(locationID, containerID[, forCorp, flagID]) -> a list of
  //   inventory packedrows [itemID, typeID, ownerID, locationID, flagID, quantity,
  //   groupID, categoryID, customInfo] + virtual [stacksize, singleton]. ⚠ Takes
  //   BOTH a locationID (args[0]) and a containerID (args[1]) — the retail
  //   signature, read positionally.
  declare({ service: "contractProxy", method: "GetItemsInContainer", kind: "read", scope: "character", paths: ["call"] }),
  // GetItemsInDockableLocation(locationID[, forCorp]) -> a `__builtin__.set`
  //   (objectex1) wrapping the SAME inventory packedrows for the items in a
  //   dockable hangar. ⚠ A SET wrapper, not a bare list — the item list rides
  //   args[0] of the set object. Session HANGAR flag (character) or corp division
  //   flags (forCorp).
  declare({ service: "contractProxy", method: "GetItemsInDockableLocation", kind: "read", scope: "character", paths: ["call"] }),
  // GetNumItemsInContainers(locationID, [containerIDs][, forCorp, flagID]) -> a
  //   dict keyed by containerID -> item count. ⚠ Takes a locationID (args[0]) and a
  //   LIST of containerIDs (args[1]); ownership-gated per container.
  declare({ service: "contractProxy", method: "GetNumItemsInContainers", kind: "read", scope: "character", paths: ["call"] }),
  // GetCourierContractFromItemID(itemID) -> the contract row (util.KeyVal via
  //   buildContractRow) a given crate item belongs to, or null. Args: args[0]=
  //   itemID. null for an item in no courier contract is a REAL "not on a
  //   contract" answer. contract/entity ids stay data (R7d); FILETIMEs bigint-safe.
  declare({ service: "contractProxy", method: "GetCourierContractFromItemID", kind: "read", scope: "character", paths: ["call"] }),
  // --- R63 plumbing sweep: structure directory READS (session/access-scoped) --
  //
  // Seventh batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // TEN read-only pairs on structureDirectory (a plain TOP-LEVEL BaseService,
  // super("structureDirectory") — no MachoBindObject), each grep-confirmed to
  // have an existing top-level Handle_* in
  // server/src/services/structure/structureDirectoryService.js. The wider
  // structureDeployment/structureControl verbs stay refused, named in the sweep
  // test below. (structureDirectory.SetStructureDescription — refused here through
  // R92 — is allowlisted by the R93 WRITES batch, confirm-gated + canManage
  // Structure-guarded, so it moved to the R93 block below.)
  // GetStructureInfo is already listed (R38) above and is NOT re-added here.
  //
  // ⚠ structureDirectory.GetStructures STAYS DELIBERATELY ABSENT — the R38
  // decision (see the GetStructureInfo note above) still holds and is REAFFIRMED
  // here: Handle_GetStructures runs buildStructureInfoDict over ARBITRARY caller-
  // supplied structure IDs with NO ownership check, and buildStructureDirectoryInfo
  // (structureState.js) surfaces fuelExpires / upkeepState / state / timerEnd /
  // reinforce_weekday+hour / next_reinforce_* / unanchoring / liquidOzoneQty — a
  // defender's fuel/reinforcement/vulnerability CALENDAR — for any structure asked
  // about. Listing it would put that operational calendar behind an
  // unauthenticated-by-ownership browser read. It remains named in the refusal
  // sweep. GetStructuresInSystem / GetSolarsystemStructures likewise stay absent:
  // they run the SAME buildStructureInfoDict for EVERY structure in a caller-named
  // system (no ownership gate), so they leak the same operational calendar for a
  // whole system — refused, and named in the sweep. This batch takes only the
  // session/access-SCOPED reads, where the RELATIONSHIP (owned-by / access-granted)
  // is what bounds what comes back.
  //
  // ⚠⚠ structureDirectory.GetMyCharacterStructures IS ALSO DELIBERATELY ABSENT,
  // and this was NOT obvious — the "My" prefix reads as session-scoped/safe. But
  // its handler is listDockableStructuresForCharacter, i.e. every structure the
  // character can DOCK AT, not only ones it OWNS, and it runs the same
  // buildStructureInfoDict — so it hands back the full operational calendar for
  // structures the character does not own. Captured LIVE from Farmer (corp
  // 98000001) on 2026-07-22: it returned "Allied Astrahus" (structureID
  // 1030000000000) owned by corp 980090001 / alliance 990091001 — NOT Farmer's
  // corp — carrying reinforce_weekday 5 / reinforce_hour 18 (its vulnerability
  // window), state 102, upkeepState, fuelExpires and liquidOzoneQty. That is
  // exactly the defender's-calendar leak R38 declined GetStructures for, only via
  // a dockable-access relationship instead of an arbitrary id. Refused, and named
  // in the sweep. The OWNED-corp directory read below (GetMyCorporationStructures,
  // listOwnedStructures — strictly ownerCorpID === session corp, role-gated) is the
  // safe way to read this same operational payload: your OWN corp's structures.
  //
  //   THE "MY" READS — scoped off the SESSION, never off an argument.
  // GetMyCorporationStructures() -> util.Dict of the SESSION corp's OWN owned
  //   structures (listOwnedStructures(session.corpid)), ROLE-GATED:
  //   canReadCorporationStructureDirectory throws CrpAccessDenied without Station
  //   Manager / Brand Manager. Own-corp + role — never an arbitrary corpID.
  declare({ service: "structureDirectory", method: "GetMyCorporationStructures", kind: "read", scope: "character", paths: ["call"] }),
  // GetCorporationStructures() -> the SAME handler: Handle_GetCorporationStructures
  //   DELEGATES to Handle_GetMyCorporationStructures (structureDirectoryService.js),
  //   so it IGNORES any argument and scopes to the session corp with the same role
  //   gate. It does NOT take an arbitrary corpID — verified in source — so it does
  //   not leak another corp's directory.
  declare({ service: "structureDirectory", method: "GetCorporationStructures", kind: "read", scope: "character", paths: ["call"] }),
  // GetMyDockableStructures([solarSystemID]) -> a bare LIST of structureIDs the
  //   SESSION character can dock at (in a given system, defaulting to the current
  //   one). ids only, session-scoped; a future UI resolves each id (R7d).
  declare({ service: "structureDirectory", method: "GetMyDockableStructures", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   THE PUBLIC-ISH LOCATION READS — name / type / position only, NO operational
  // fields, so no ownership gate is needed (and none leaks).
  // GetStructureMapData([solarSystemID]) -> CachedMethodCallResult wrapping a
  //   CRowset (carbon...CRowset) of packedrows over
  //   [groupID, typeID, itemID, itemName, locationID, orbitID, connector, x, y, z,
  //   celestialIndex, orbitIndex] (buildStructureMapList). ⚠ This is the MAP shape,
  //   NOT buildStructureDirectoryInfo — it carries NO fuel/reinforce/vulnerability,
  //   only where a structure is and what it is called. Two wrappers to unpeel
  //   (cache result -> CRowset).
  declare({ service: "structureDirectory", method: "GetStructureMapData", kind: "read", scope: "character", paths: ["call"] }),
  // GetStructureDescription(structureID) -> a plain STRING (the structure bio,
  //   capped at 1000 chars), or "" if unknown. The simplest read here: no marshaled
  //   wrapper, no operational field. Args: args[0]=structureID.
  declare({ service: "structureDirectory", method: "GetStructureDescription", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   THE ACCESS-SCOPED READS — bounded by what the SESSION character may do.
  // CheckMyDockingAccessToStructures([structureIDs]) -> a bare LIST of the subset
  //   of the requested ids the SESSION character can dock at (canCharacterDock...).
  //   Args: args[0]=list of ids to test — a pure access filter, no structure detail
  //   comes back, only which ids passed.
  declare({ service: "structureDirectory", method: "CheckMyDockingAccessToStructures", kind: "read", scope: "character", paths: ["call"] }),
  // GetMyAccessibleOnlineCynoBeaconStructures() -> a LIST of
  //   [structureID, typeID, ownerID, solarSystemID, state, itemName] entries, ONLY
  //   for online, non-jammed cyno beacons the SESSION character has service access
  //   to (characterHasStructureService). Access-gated; ids stay data (R7d).
  declare({ service: "structureDirectory", method: "GetMyAccessibleOnlineCynoBeaconStructures", kind: "read", scope: "character", paths: ["call"] }),
  // GetSolarSystemsWithBeacons() -> a bare LIST of solarSystemIDs that have an
  //   online, non-jammed cyno beacon. ⚠ NOT character-scoped, but it returns ONLY
  //   solar-system ids — no structure id, no owner, no operational field — so it is
  //   system-presence info, not a structure's operational calendar. ids as data.
  declare({ service: "structureDirectory", method: "GetSolarSystemsWithBeacons", kind: "read", scope: "character", paths: ["call"] }),
  // GetValidWarHQs(ownerID) -> a LIST of war-HQ KeyVal payloads (typeID, structureID,
  //   upkeepState, wars, ownerID, solarSystemID, itemName, inSpace), ACCESS-GATED:
  //   canRequestWarHQsForOwner returns empty unless ownerID is the SESSION corp or
  //   alliance — so a browser can only ask about its OWN corp/alliance HQs, never an
  //   arbitrary owner's. Args: args[0]=ownerID.
  declare({ service: "structureDirectory", method: "GetValidWarHQs", kind: "read", scope: "character", paths: ["call"] }),
  // GetJumpBridgesWithMyAccess() -> [pairsList, hasAccessIDs, hasNoAccessIDs]: the
  //   Ansiblex bridge pairs plus, split by the SESSION character's service access,
  //   which bridge ids they can/cannot use. Session-scoped; ids stay data (R7d).
  declare({ service: "structureDirectory", method: "GetJumpBridgesWithMyAccess", kind: "read", scope: "character", paths: ["call"] }),
  // --- R64 plumbing sweep: agent / mission READS (public NPC info + own progress) --
  //
  // Eighth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // NINE read-only pairs on agentMgr, each grep-confirmed to have an existing
  // Handle_* in server/src/services/agent/agentMgrService.js. agentMgr is the one
  // service they all register under: the retail client-local `agents` service and
  // the `epicArcStatus`/`infosvc` accessors resolve to these agentMgr handlers
  // server-side. The R4/R6 agent pairs (GetAgents / MachoBindObject / DoAction /
  // GetMissionBriefingInfo / GetMissionObjectiveInfo / GetMissionKeywords /
  // GetAgentLocationWrap / GetStandingGainsForMission / GetMyJournalDetails) are
  // already listed above and are NOT re-added here. The agentMgr nav/journal
  // MUTATORS (RemoveOfferFromJournal / GotoLocation / WarpToLocation /
  // WarpToAgentInSpace) — refused here through R92 — are allowlisted by the R93
  // WRITES batch (confirm-gated; docked => nav returns not-in-space), so they
  // moved to the R93 block below.
  //
  //   OWNERSHIP-SAFETY (verified LIVE before listing — R63's lesson: a "safe" hint
  // is not a guarantee). The three agentID reads return PUBLIC NPC-agent reference
  // data (agentTypeID / divisionID / level / stationID / corporationID / factionID
  // — the same public fields the already-shipping Agent Finder exposes) and take an
  // arbitrary agentID BY DESIGN (retail resolves any NPC agent this way); no
  // player-private field is present. The four own-progress / own-journal reads are
  // scoped OFF THE SESSION (session.characterID, or the bound agent), never off a
  // caller argument, so a browser only ever reads its OWN journal / career / epic-
  // arc progress. GetDungeonShipRestrictions returns STATIC dungeon ship-restriction
  // reference data (allowed/restricted shipTypeIDs, resolveDungeonShipRestrictions),
  // reading no session and no bound agent — no entity's private state. None leaks
  // another entity's private data.
  //
  //   THE THREE PUBLIC NPC-AGENT READS — take an agentID, return public info.
  // GetAgentStaticInfo(agentID) -> the agent record marshaled (agentID / agentTypeID
  //   / divisionID / level / stationID / corporationID / factionID …). ⚠ Side effect:
  //   sendAgentAdded(session, agentID) pushes an OnAgentAdded NOTIFICATION (a client
  //   cache-prime, NOT a game-state write) — the retail client itself calls this as a
  //   read. Args: [agentID].
  declare({ service: "agentMgr", method: "GetAgentStaticInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetAgentByID(agentID) -> the same public agent record (retail's `agents` client
  //   service reads it to label an NPC agent); same public fields, same
  //   sendAgentAdded notification side effect. Args: [agentID].
  declare({ service: "agentMgr", method: "GetAgentByID", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetSolarSystemOfAgent(agentID) -> the agent's solarSystemID (a bare int) or null:
  //   the public location of a public NPC agent. Args: [agentID].
  declare({ service: "agentMgr", method: "GetSolarSystemOfAgent", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  //   THE OWN-PROGRESS / OWN-JOURNAL READS — scoped off the SESSION, never an arg.
  // GetMyEpicArcStatus() -> the character's OWN epic-arc mission-status map
  //   (getMyEpicArcStatus(session.characterID)); no args. Empty is legitimate (no
  //   epic arc started).
  declare({ service: "agentMgr", method: "GetMyEpicArcStatus", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetCompletedCareerAgentIDs([agentIDs]) -> for the SESSION character, which of the
  //   passed career-agent ids it has completed ({agentID -> bool}). The only argument
  //   is the LIST of ids to CHECK; the completion set is read off session.characterID,
  //   so a caller cannot read another character's progress. ⚠ arg is a LIST in
  //   args[0]; an empty list returns {} (a real "asked about none"). Args: [[agentID, …]].
  declare({ service: "agentMgr", method: "GetCompletedCareerAgentIDs", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  //   THE BOUND-AGENT READS — dispatched on the agent moniker (Moniker('agentMgr',
  // agentID) via MachoBindObject, the R4 two-step), each resolving the agentID from
  // the bound context and the characterID from the session, so they read the SESSION
  // character's own mission/agent relationship — never another char's. Like the R4
  // bound reads (GetMissionBriefingInfo …), they are listed once here and dispatched
  // through boundCall in the BFF.
  // GetMissionJournalInfo() -> the char's own journal detail for the bound agent's
  //   mission (getMissionJournalInfo(session.characterID, boundAgentID)); null when
  //   the char has no mission with that agent (a real state).
  declare({ service: "agentMgr", method: "GetMissionJournalInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetInfoServiceDetails() -> the bound agent's info-window service detail (agentID,
  //   stationID, level, services list) for the session char; the retail info panel
  //   reads it. Own-session scoped.
  declare({ service: "agentMgr", method: "GetInfoServiceDetails", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetEntryPoint() -> the [x, y, z] entry point of the bound agent's mission dungeon
  //   for the session char, or null when there is no active dungeon (a real state).
  declare({ service: "agentMgr", method: "GetEntryPoint", kind: "read", scope: "character", paths: ["call","bound"] }),
  //
  //   THE STATIC DUNGEON-RESTRICTION READ — reference data, no entity state.
  // GetDungeonShipRestrictions(dungeonID[, gateID]) -> {allowedShipTypes,
  //   restrictedShipTypes, nonDefaultShipRestrictions} for a dungeon, computed from
  //   static dungeon connection data + the ship-type registry (resolveDungeonShip
  //   Restrictions); it reads no session and no bound agent — a pure reference read.
  //   null when the dungeon is unknown or unrestricted (a real state). Args:
  //   [dungeonID, gateID].
  declare({ service: "agentMgr", method: "GetDungeonShipRestrictions", kind: "read", scope: "character", paths: ["call","bound"] }),
  // --- R65 plumbing sweep: utility READS (insurance / corp+alliance fittings / bookmarks) --
  //
  // Ninth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // TEN read-only pairs across three services, each grep-confirmed to have an
  // existing TOP-LEVEL Handle_* (never a new handler; every mutator sibling stays
  // refused, named in the sweep test below).
  //
  //   OWNERSHIP-SAFETY (verified LIVE before listing — R63's lesson: a "My"/"safe"
  // hint is not a guarantee). Every read below returns either the SESSION's own
  // data or genuinely PUBLIC / static reference data; none returns another entity's
  // private state. Verified live as Farmer (140000005 / corp 98000001) 2026-07-22.
  //
  //   INSURANCE (insurance/insuranceService.js) — the char's SHIP-insurance
  // policies + the public premium tables. These are ship-INSURANCE contracts, NOT
  // player contracts.
  // GetContracts([isCorp]) -> util.KeyVal list of the char's own active insurance
  //   policies (listContracts scopes the owner to session.characterID; the corp
  //   branch additionally requires the accountant role). Empty is legitimate (no
  //   ship insured). Called with no arg (char policies). Args: [] / [isCorp].
  declare({ service: "insuranceSvc", method: "GetContracts", kind: "read", scope: "character", paths: ["call"] }),
  // GetContractForShip(shipID) -> the one active policy for a ship, or null.
  //   canSessionSeeContract gates it: the contract is returned ONLY when its
  //   ownerID is the session char (or the session corp with the accountant role),
  //   so a shipID the caller does not own reads null — verified live (an un-owned
  //   shipID returned null, not another owner's policy). Args: [shipID].
  declare({ service: "insuranceSvc", method: "GetContractForShip", kind: "read", scope: "character", paths: ["call"] }),
  // GetInsurancePrice(shipTypeID) -> the full insurance base price for a ship TYPE
  //   (getFullInsurancePrice, static price authority). PUBLIC reference data keyed
  //   by typeID; no entity state. Args: [shipTypeID].
  declare({ service: "insuranceSvc", method: "GetInsurancePrice", kind: "read", scope: "character", paths: ["call"] }),
  // GetInsurancePrices([typeIDs]) -> {typeID -> full base price} for a list of ship
  //   TYPES. Same PUBLIC static table, batched. Args: [[typeID, …]].
  declare({ service: "insuranceSvc", method: "GetInsurancePrices", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   CORP / ALLIANCE FITTING LIBRARIES (fitting/{corp,alliance}FittingMgrService.js)
  // — the shared saved-fitting libraries beside R57's CHAR library
  // (charFittingMgr.GetFittings, already listed above). assertSessionCanAccessOwner
  // gates each: with no owner arg the owner defaults to the SESSION's own corp /
  // alliance, and a foreign owner id throws OWNER_SCOPE_DENIED — so a browser only
  // ever reads its own corp/alliance library (verified live: a foreign corp id was
  // denied). Community fittings are public by design.
  //
  // R91 Phase-3 top-level WRITE — corpFittingMgr.SaveManyFittings (bulk import to
  // the corp library), confirm-gated at the BFF. ⚠ ARG-INJECTION — GUARDED: the
  // handler resolves the ownerID and then assertSessionCanMutateOwner(session,
  // ownerID, CORPORATION) before saving, so a foreign corp ownerID is a
  // permission throw. The corp DELETE/rename siblings (DeleteFitting /
  // DeleteManyFittings / UpdateNameAndDescription / SaveFitting / UpdateFitting)
  // stay absent this batch — only the char side + corp bulk-save are wired.
  // corpFittingMgr.GetFittings([ownerID]) -> a CachedMethodCallResult wrapping a
  //   {fittingID -> util.KeyVal} dict of the SESSION corp's saved fits. Empty is
  //   legitimate. Called with no arg (own corp). Args: [] / [corpID(self)].
  declare({ service: "corpFittingMgr", method: "GetFittings", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpFittingMgr", method: "SaveManyFittings", kind: "mutation", scope: "character", paths: ["call"] }),
  // corpFittingMgr.GetCommunityFittings() -> a CachedMethodCallResult wrapping the
  //   PUBLIC community fitting library (owner 1000282); read-only, no entity state.
  declare({ service: "corpFittingMgr", method: "GetCommunityFittings", kind: "read", scope: "character", paths: ["call"] }),
  // allianceFittingMgr.GetFittings([ownerID]) -> a {fittingID -> util.KeyVal} dict
  //   (RAW, not cache-wrapped) of the SESSION alliance's saved fits. Same owner
  //   gate; a char with no alliance reads OWNER_SCOPE_DENIED (a real "no alliance"
  //   state, not a leak). Called with no arg (own alliance). Args: [] / [allianceID(self)].
  declare({ service: "allianceFittingMgr", method: "GetFittings", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   BOOKMARKS (character/accessGroupBookmarkMgrService.js) — the char's own
  // location bookmarks + the folders it can administer. Every read scopes off
  // session.characterID and gates folder access through resolveFolderView (returns
  // null / throws FolderAccessDenied when the char has no access), so no other
  // character's private folders leak — verified live (a foreign folderID was
  // access-denied, not returned). Every bookmark/folder MUTATOR (AddFolder /
  // UpdateFolder / DeleteFolder / BookmarkLocation / DeleteBookmarks / … ) stays
  // refused.
  // GetMyActiveBookmarks() -> [folders, bookmarks, subfolders] lists for the
  //   session char's active folders. Empty is legitimate. No args.
  declare({ service: "accessGroupBookmarkMgr", method: "GetMyActiveBookmarks", kind: "read", scope: "character", paths: ["call"] }),
  // GetFolderInfo(folderID) -> one folder's KeyVal view IF the session char has at
  //   least view access (resolveFolderView gates it); a non-accessible / unknown
  //   folderID throws FolderAccessDenied / BookmarkFolderNoLongerThere rather than
  //   revealing it. Args: [folderID].
  declare({ service: "accessGroupBookmarkMgr", method: "GetFolderInfo", kind: "read", scope: "character", paths: ["call"] }),
  // SearchFoldersWithAdminAccess() -> the session char's personal folders + the
  //   shared folders it has ADMIN access to (listFoldersWithAdminAccess); scoped to
  //   the char, no caller argument. Empty is legitimate. No args.
  declare({ service: "accessGroupBookmarkMgr", method: "SearchFoldersWithAdminAccess", kind: "read", scope: "character", paths: ["call"] }),
  // --- R66 plumbing sweep: pvp-info READS (bounties / wars / killmail) ---------
  //
  // Tenth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // FIFTEEN read-only pairs across three services, each grep-confirmed to have an
  // existing TOP-LEVEL Handle_* (never a new handler; every mutator sibling stays
  // refused, named in the sweep test below).
  //
  //   OWNERSHIP-SAFETY (verified LIVE before listing — R63's lesson: a "safe" hint
  // is not a guarantee). Bounties, wars and killmails are LARGELY PUBLIC data in
  // EVE (a placed bounty, a declared war and a killmail are all public knowledge),
  // so the leak risk is low — but every read below was still checked. The kill-
  // rights reads return ONLY rights that are FOR SALE and open (or restricted to
  // the SESSION's own char/corp/alliance): killRightState.hasSaleAccess gates each
  // to price !== null AND (restrictedTo === null OR restrictedTo ∈ the session's
  // own owner ids), so a browser never sees a private, not-for-sale right on
  // another character. Verified live as Farmer (140000005 / corp 98000001)
  // 2026-07-22.
  //
  //   BOUNTIES (bounty/bountyProxyService.js) — bountyProxy is a plain BaseService
  // (super("bountyProxy"), NO MachoBindObject — top-level only). GetMyKillRights is
  // already listed (R57) and NOT re-added. Every bountyProxy MUTATOR stays refused,
  // named in the sweep below: AddToBounty (spends ISK), SellKillRight,
  // CancelSellKillRight, and the GM_* siblings.
  // GetBounties([targetIDs]) -> {type:"list", items:[[targetID, util.KeyVal{targetID,
  //   bounty, corporationID, allianceID}], ...]}: the bounty POOLS on the requested
  //   targets (public). ⚠ With an EMPTY arg the handler resolves to buildKnown
  //   BountyOwnerIds — every known char/corp/alliance — so arg-less returns the whole
  //   public bounty board. bounty amounts are ISK (bigint-safe); target/corp/alliance
  //   ids stay data (R7d).
  declare({ service: "bountyProxy", method: "GetBounties", kind: "read", scope: "character", paths: ["call"] }),
  // GetMyBounties() -> {type:"list", items:[util.KeyVal{contributionID, targetID,
  //   amount, corporationID, allianceID}]}: the bounties THIS character has PLACED
  //   (listContributionsForContributor(session.characterID)) — session-scoped, no
  //   args. Empty is a REAL "placed no bounties" state. amount is bigint ISK.
  declare({ service: "bountyProxy", method: "GetMyBounties", kind: "read", scope: "character", paths: ["call"] }),
  // GetKillRightsOnCharacters([toIDs]) -> {type:"list", items:[util.KeyVal{killRightID,
  //   fromID, toID, expiryTime(long), price, restrictedTo}]}: the FOR-SALE kill rights
  //   on the requested characters the session may buy (hasSaleAccess gate above). ⚠ arg
  //   is a LIST of target ids in args[0]; an empty list returns [] (a real "asked about
  //   none"). Same row shape as R57's GetMyKillRights; ids stay data (R7d), price bigint.
  declare({ service: "bountyProxy", method: "GetKillRightsOnCharacters", kind: "read", scope: "character", paths: ["call"] }),
  // GetBountiesAndKillRights([bountyTargetIDs],[killRightTargetIDs]) -> [bountiesList,
  //   killRightsList]: the two reads above in one 2-tuple (public bounty pools + for-sale
  //   kill rights). bountyTargetIDs empty resolves to the whole board (as GetBounties);
  //   killRightTargetIDs empty returns [].
  declare({ service: "bountyProxy", method: "GetBountiesAndKillRights", kind: "read", scope: "character", paths: ["call"] }),
  // The RANKED BOUNTY LEADERBOARDS — the top 10 bounty pools by owner kind, each a
  //   [list<util.KeyVal{targetID, bounty, corporationID, allianceID}>, resultTime(long)]
  //   2-tuple. Public leaderboard data; no args, no session scope. Empty is legitimate.
  declare({ service: "bountyProxy", method: "GetTopPilotBounties", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "bountyProxy", method: "GetTopCorpBounties", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "bountyProxy", method: "GetTopAllianceBounties", kind: "read", scope: "character", paths: ["call"] }),
  // SearchCharBounties(targetID) -> {type:"list", items:[[rank, util.KeyVal{...pool}]]}
  //   | {type:"list", items:[]}: where a character sits in the ranked bounty pools (or
  //   empty when not ranked). Public; args[0]=targetID. targetID stays data (R7d).
  declare({ service: "bountyProxy", method: "SearchCharBounties", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   WARS (corporation/warsInfoMgrService.js) — warsInfoMgr is a plain BaseService
  // (super("warsInfoMgr"), NO MachoBindObject — top-level only) and is READ-ONLY:
  // it defines only these six handlers, no mutator. The war WRITE surface is the
  // DISTINCT bound warRegistry service (CreateWarAllyOffer / AcceptSurrender / …) and
  // corpRegistry.DeclareWarAgainst — neither is on warsInfoMgr and neither is listed.
  // War records are PUBLIC (a war declaration is public knowledge); they carry warID,
  // declaredByID, againstID, the FILETIME timestamps, billID, mutual, openForAllies,
  // allies and reward — no operational-calendar field like the structure reads had.
  // GetWarsByOwnerID(ownerID) -> CachedMethodCallResult wrapping a CRowset over the
  //   17-column WAR header (warID, declaredByID, againstID, timeDeclared/Started/Finished
  //   FILETIMEs, retracted, retractedBy, billID, mutual, createdFromWarID, openForAllies,
  //   canBeRetracted, reasonEnded, warHQ, noOfAllies, reasonStarted). ⚠ TWO wrappers to
  //   unpeel (cache result -> CRowset), exactly as the R61 corp-asset reads. Public;
  //   entity ids stay data (R7d); FILETIMEs bigint.
  declare({ service: "warsInfoMgr", method: "GetWarsByOwnerID", kind: "read", scope: "character", paths: ["call"] }),
  // GetWarsByOwners([ownerIDs]) -> {type:"dict", entries:[[ownerID, {type:"dict",
  //   entries:[[warID, util.KeyVal{...war}]]}], ...]}: the wars for each requested owner,
  //   as a per-owner dict of warID -> war KeyVal. ⚠ arg is a LIST of owner ids in args[0].
  declare({ service: "warsInfoMgr", method: "GetWarsByOwners", kind: "read", scope: "character", paths: ["call"] }),
  // GetTop50([maxWarID]) -> CachedMethodCallResult wrapping the SAME war CRowset,
  //   the 50 most-recent wars below maxWarID (0 = newest 50). Public war board.
  declare({ service: "warsInfoMgr", method: "GetTop50", kind: "read", scope: "character", paths: ["call"] }),
  // GetWarsRequiringAssistance([ownerID]) -> {type:"list", items:[util.KeyVal{...war}]}:
  //   the wars where ownerID is the DEFENDER and openForAllies (the "help wanted" board);
  //   ownerID falls back to the SESSION alliance/corp when 0. Public.
  declare({ service: "warsInfoMgr", method: "GetWarsRequiringAssistance", kind: "read", scope: "character", paths: ["call"] }),
  // GetWarsForStructure(structureID) -> {type:"list", items:[util.KeyVal{...war}]}: the
  //   wars associated with a structure, newest first. Public; args[0]=structureID.
  declare({ service: "warsInfoMgr", method: "GetWarsForStructure", kind: "read", scope: "character", paths: ["call"] }),
  // GetPublicWarInfo(warID) -> util.KeyVal{...war} | null: one war's public detail (the
  //   handler is literally named "public"); null for an unknown warID (a real state).
  //   args[0]=warID.
  declare({ service: "warsInfoMgr", method: "GetPublicWarInfo", kind: "read", scope: "character", paths: ["call"] }),
  //
  //   KILLMAIL (corporation/warStatisticMgrService.js). ⚠ VERIFY-FIRST BINDING
  // (flagged in the worklist): warStatisticMgr defines MachoResolveObject /
  // MachoBindObject (it IS a bindable service, and GetBaseInfo/GetKills/GetKillsByGroup
  // are BOUND reads that resolve the warID from session._boundWarStatisticID). BUT
  // Handle_GetKillMail(args) reads killID straight from args[0] (normalizeKillmailIDArg)
  // and does NOT touch the bound context, so it answers a plain TOP-LEVEL /call — the
  // preferred binding per the worklist. Confirmed live: a top-level call to
  // warStatisticMgr.GetKillMail(killID) dispatched through the ordinary callMethod seam
  // and returned without any MachoBindObject step. Only GetKillMail is exposed; the
  // bound-only siblings (MachoBindObject / GetBaseInfo / GetKills / GetKillsByGroup) and
  // MachoResolveObject stay refused, named in the sweep below.
  // GetKillMail(killID[, hashValue]) -> util.KeyVal killmail payload | null: one public
  //   killmail by id (an optional hashValue verifies it; a mismatch or unknown id -> null,
  //   a real state). Killmails are public. victim/attacker/ship ids stay data (R7d); ISK
  //   damage/value fields are bigint-safe, killTime a bigint FILETIME.
  declare({ service: "warStatisticMgr", method: "GetKillMail", kind: "read", scope: "character", paths: ["call"] }),
  // --- R68 plumbing sweep: map / starmap READS (the whole map read set) --------
  //
  // Eleventh batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // SEVENTEEN read-only pairs on ONE service (map / services/map/mapService.js),
  // each grep-confirmed to have an existing TOP-LEVEL Handle_* (map extends
  // BaseService super("map") with NO MachoBindObject — the R1/R2 GetStationInfo
  // pair already dispatches top-level, proving the whole service is). Never a new
  // handler; the map mutating/config siblings stay refused before dispatch.
  //
  //   OWNERSHIP-SAFETY (verified LIVE as Farmer 140000005 / corp 98000001,
  // 2026-07-22 — R63's lesson: a "My"/"safe" hint is not a guarantee). Most map
  // reads are PUBLIC starmap/region data (sov, incursion, fac-war, beacon counts,
  // station counts) — no owner/location arg points them at another player. The
  // four flagged reads were each checked against the handler AND live:
  //   • GetMyExtraMapInfo — since stock 261223.2 the online, undocked members of
  //     the session's OWN corporation and their systems (the client's corp map
  //     filter). The corporation comes from the saved record of the session's
  //     character, with NO arg that can name another one.
  //   • GetMyExtraMapInfoAgents — since stock 261223.2 the standings toward the
  //     SESSION's character (getSessionCharacterID, no argument can name another). Safe.
  //   • GetSolarSystemVisits — session-scoped via getSessionCharacterID(session)
  //     with NO arg that can override the character, so it returns ONLY the
  //     session's own visit rows; a caller cannot point it at another character.
  //   • GetHistory — NOT session-scoped: keyed off (statID, hours) args, it
  //     answers GLOBAL aggregate map statistics (jumps/kills per system), never a
  //     personal history. Public.
  //
  // GetStationCount() -> {type:"list", items:[[solarSystemID, count], ...]} for
  //   EVERY known system (ignores args; built from worldData). Public/global.
  declare({ service: "map", method: "GetStationCount", kind: "read", scope: "character", paths: ["call"] }),
  // GetSolarsystemItems(solarSystemID) -> Rowset[groupID, typeID, itemID, itemName,
  //   locationID, orbitID, connector, x, y, z, celestialIndex, orbitIndex]: the
  //   celestials/belts/stations/gates/structures in one system. args[0]=systemID;
  //   an unknown/0 system answers an EMPTY rowset (a real state). Public; ids stay
  //   data (R7d), positions are reals.
  declare({ service: "map", method: "GetSolarsystemItems", kind: "read", scope: "character", paths: ["call"] }),
  // GetHistory(statID, hours) -> CachedMethodCallResult wrapping Rowset[solarSystemID,
  //   value1, value2, value3]: the aggregate map-stat history (statID 1=jumps,
  //   3=kills, 5=facwar kills) over `hours`. ⚠ TWO wrappers to unpeel (cache result
  //   -> Rowset). NOT session-scoped — global aggregate, never personal. Empty is a
  //   real "no activity in this seeded world" state.
  declare({ service: "map", method: "GetHistory", kind: "read", scope: "character", paths: ["call"] }),
  // GetSolarSystemVisits() -> Rowset[lastDateTime, solarSystemID, visits]: the
  //   SESSION character's own per-system visit tally (getSessionCharacterID; no arg
  //   override). lastDateTime is a FILETIME; empty is a real "no visits" state.
  declare({ service: "map", method: "GetSolarSystemVisits", kind: "read", scope: "character", paths: ["call"] }),
  // GetBeaconCount() -> {type:"dict", entries:[[solarSystemID, count], ...]}: the
  //   active FLEET-BEACON count per system (public/global; empty when no fleets have
  //   lit a beacon). No args, no session scope.
  declare({ service: "map", method: "GetBeaconCount", kind: "read", scope: "character", paths: ["call"] }),
  // GetCurrentSovData(locationID) -> Rowset[locationID, solarSystemID, constellationID,
  //   regionID, ownerID, allianceID, corporationID, claimStructureID, infrastructureHubID,
  //   stationID, claimTime(long)]: current sovereignty claims (locationID default 0 =
  //   all). Public; ids stay data (R7d), claimTime bigint FILETIME. Empty in highsec.
  declare({ service: "map", method: "GetCurrentSovData", kind: "read", scope: "character", paths: ["call"] }),
  // GetRecentSovActivity() -> Rowset[solarSystemID, ownerID, oldOwnerID, stationID,
  //   changeTime(long)]: recent sov ownership changes (public; argless). Empty is real.
  declare({ service: "map", method: "GetRecentSovActivity", kind: "read", scope: "character", paths: ["call"] }),
  // GetFacWarZoneInfo(factionID) -> util.KeyVal{factionID, systemUpgradeLevel:dict}:
  //   the faction-warfare contested-zone summary for a militia faction. Public;
  //   args[0]=factionID (an empty/0 dict is a real "no FW contest" state).
  declare({ service: "map", method: "GetFacWarZoneInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetDeadspaceAgentsMap(languageID) / GetDeadspaceComplexMap(languageID) -> null
  //   in this world (the static deadspace overlays are not modelled). A legitimate
  //   "no overlay" answer, not a failure; args[0]=languageID.
  declare({ service: "map", method: "GetDeadspaceAgentsMap", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "map", method: "GetDeadspaceComplexMap", kind: "read", scope: "character", paths: ["call"] }),
  // GetMyExtraMapInfo() -> Rowset[characterID, locationID]: online, undocked members of
  //   the session's own corporation (see ownership note above).
  // GetMyExtraMapInfoAgents() -> Rowset[fromID, rank] for the session's character. Both argless.
  declare({ service: "map", method: "GetMyExtraMapInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "map", method: "GetMyExtraMapInfoAgents", kind: "read", scope: "character", paths: ["call"] }),
  // GetConstellationLPData(constellationID) -> EMPTY Rowset[solarSystemID,
  //   loyaltyPoints] (the FW LP overlay is not seeded). Public; args[0]=constellationID.
  declare({ service: "map", method: "GetConstellationLPData", kind: "read", scope: "character", paths: ["call"] }),
  // GetAllRoamingWeatherSystems() -> EMPTY Rowset[locationID, sceneType] (no roaming
  //   weather seeded). Public/global; argless. Empty is a real state.
  declare({ service: "map", method: "GetAllRoamingWeatherSystems", kind: "read", scope: "character", paths: ["call"] }),
  // GetSecurityModifiedSystems() -> EMPTY Rowset[solarSystemID]: systems whose
  //   security was modified (e.g. Triglavian invasion). ⚠ This is the MAP read; the
  //   distinct securityMgr.get_modified_systems is NOT wired. Public; argless.
  declare({ service: "map", method: "GetSecurityModifiedSystems", kind: "read", scope: "character", paths: ["call"] }),
  // GetIncursionGlobalReport() -> {type:"list", items:[util.KeyVal{taleID,
  //   templateClassID, templateNameID, stagingSolarSystemID, aggressorFactionID, state,
  //   influence, hasFinalEncounter, effects, rewardGroupID, incursedSystems, severity,
  //   hasChat, ...}]} | []: every active incursion (public/global). Empty = no
  //   incursions seeded, a real state.
  declare({ service: "map", method: "GetIncursionGlobalReport", kind: "read", scope: "character", paths: ["call"] }),
  // GetSystemsInIncursions() -> Rowset[locationID, sceneType, templateNameID]: the
  //   systems currently under incursion (public/global; argless). Empty is real.
  declare({ service: "map", method: "GetSystemsInIncursions", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "RWManager", method: "get_closest_rw_stations", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "RWManager", method: "solarsystem_contains_rw_instances", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "insurgencySolarsystem", method: "GetAllVisibleCampaigns", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "rewardMgr", method: "GetRewardLPLogs", kind: "read", scope: "character", paths: ["call"] }),
  // --- R69 plumbing sweep: in-space info-service READS (sov / ESS / pvp-filament / fleet ads) --
  //
  // Twelfth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // EIGHTEEN read-only pairs across FOUR services, each grep-confirmed to have an
  // existing TOP-LEVEL Handle_* (every one of these services extends BaseService
  // with NO MachoBindObject — they dispatch top-level like map/agentMgr). Never a
  // new handler; every mutating/action sibling stays refused before dispatch (the
  // refusal sweep in webGatewayServiceCall.test.js names the notable ones).
  //
  //   OWNERSHIP-SAFETY (verified LIVE as Farmer 140000005 on 2026-07-22, and the
  // three flagged seams cross-checked against a SECOND session — R63's lesson: a
  // "My"/"safe" hint is not a guarantee, read the handler AND check live):
  //   • pvpFilamentMgr.GetCharacterStatistics — the flagged one — takes
  //     [matchTypeID, scheduleID], NOT a charID, and returns a HARDCODED all-zero
  //     statistics dict (CHARACTER_STATISTIC_FIELDS) that reads NOTHING off any
  //     character store. There is no charID parameter and no per-character data
  //     path, so no foreign character's stats can be requested or returned. Live:
  //     a second session got the identical zeroed dict. Safe by construction.
  //   • essMgr.GetMainBankTheftsForClientSolarSystem / GetReserveBank... — keyed by
  //     systemID (arg OR session), they answer the SYSTEM's ESS theft history
  //     (state.theftHistory{Main,Reserve}) — public in-space ESS broadcast events,
  //     not the requesting character's private ledger nor any single character's
  //     private data. A caller can only ever read a system's public event list.
  //     Live: empty for Farmer's highsec system (a real "no ESS theft" state).
  //   • fleetProxy.GetMyFleetFinderAdvert — DESPITE the "My" prefix, its handler
  //     derives the fleet purely from getSessionCharacterID(session) (no caller id)
  //     and returns ONLY the session's own fleet's registered advert (null when not
  //     in a fleet). Live: null for docked Farmer. Safe.
  //   • fleetProxy.GetAvailableFleetAds is the public fleet-finder listing, but
  //     session-FILTERED (isAdvertOpenToSession) so a caller sees only ads open to
  //     them. sovMgr's six reads are PUBLIC solar-system sovereignty data (structures/
  //     claim/hub/fuel-access-group) keyed by systemID or session — no owner arg
  //     points them at private data. essMgr.GetDataForClientSolarSystem is the public
  //     in-space ESS state; IsClientLinkedToReserveBank is a session-scoped boolean.
  //
  // sovMgr (services/map/sovMgrService.js). GetSovStructuresInfoForLocalSolarSystem()
  //   -> list<KeyVal{itemID,typeID,ownerID,corporationID,allianceID,solarSystemID,
  //   campaignState|null,vulnerabilityState|null,defenseMultiplier,isCapital}> for the
  //   SESSION's system; GetSovStructuresInfoForSolarSystem(systemID) is the SAME payload
  //   keyed by args[0]. Public; empty list in highsec (no sov structures) — a real state.
  declare({ service: "sovMgr", method: "GetSovStructuresInfoForLocalSolarSystem", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "sovMgr", method: "GetSovStructuresInfoForSolarSystem", kind: "read", scope: "character", paths: ["call"] }),
  // GetSystemSovereigntyInfo(systemID) -> objectex1 SovClaimInfo[claimStructureID,
  //   corporationID, allianceID] | null; GetInfrastructureHubInfo(systemID) -> objectex1
  //   SovHubInfo[hubID, corporationID, allianceID, claimTime(long)] | null. Positional
  //   header args (header[1]); null in highsec. Public; ids stay data (R7d), claimTime bigint.
  declare({ service: "sovMgr", method: "GetSystemSovereigntyInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "sovMgr", method: "GetInfrastructureHubInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetSovHubFuelAccessGroup(systemID) -> the hub's fuel-access-group id | null (a system-
  //   scoped hub setting); IsOnLocalSovHubFuelAccessGroup() -> bool (session-derived). Both
  //   read-only; the SetSovHubFuelAccessGroup / Acquire/DestroySkyhooks WRITERS stay refused.
  declare({ service: "sovMgr", method: "GetSovHubFuelAccessGroup", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "sovMgr", method: "IsOnLocalSovHubFuelAccessGroup", kind: "read", scope: "character", paths: ["call"] }),
  // essMgr (services/dynamic/essMgrService.js). GetDataForClientSolarSystem(systemID?) ->
  //   dict{essID,beaconID,typeID,solarSystemID,currentOutput,mainValue,reserveValue,
  //   mainBankLink|null,reserveBankLastPulseInitiated(long)|null,reserveBankPulsesRemaining,
  //   reserveBankPulsesTotal,reserveBankActiveLinks} | null (null when the system has no ESS —
  //   a real state). Public in-space ESS state; ISK values (main/reserveValue) bigint-safe.
  declare({ service: "essMgr", method: "GetDataForClientSolarSystem", kind: "read", scope: "character", paths: ["call"] }),
  // IsClientLinkedToReserveBank() -> bool for the SESSION character in the SESSION system.
  declare({ service: "essMgr", method: "IsClientLinkedToReserveBank", kind: "read", scope: "character", paths: ["call"] }),
  // GetMainBankTheftsForClientSolarSystem(systemID?) / GetReserveBankTheftsForClientSolarSystem
  //   (systemID?) -> list of the SYSTEM's public ESS theft events (empty when none). See the
  //   ownership note above: system-scoped public in-space data, not a private ledger. The ESS
  //   LINK/UNLINK/UNLOCK WRITERS on this service stay refused.
  declare({ service: "essMgr", method: "GetMainBankTheftsForClientSolarSystem", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "essMgr", method: "GetReserveBankTheftsForClientSolarSystem", kind: "read", scope: "character", paths: ["call"] }),
  // pvpFilamentMgr (services/activity/pvpFilamentMgrService.js — the abyssal Proving Grounds
  //   event surface). GetAllEvents()/GetActiveEvents() -> empty dict; GetMostRecentEvent()/
  //   GetNextEventDate() -> null; all four are "no Proving Grounds event in this world" states.
  declare({ service: "pvpFilamentMgr", method: "GetAllEvents", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "GetActiveEvents", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "GetMostRecentEvent", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "GetNextEventDate", kind: "read", scope: "character", paths: ["call"] }),
  // ⚠ GetLeaderboard(matchTypeID, scheduleID) and GetCharacterStatistics(matchTypeID,
  //   scheduleID) RETURN null and push the data as an OnPVPFilaments{Leaderboard,
  //   CharacterStatistics} NOTIFICATION — the gateway captures it in the response envelope's
  //   `notifications` array (drain-on-read), so the decoder reads it from there, not `result`.
  //   Both carry empty/zeroed data (leaderboard entries:[]; stats rank/wins/losses/draws all 0)
  //   in this world. GetCharacterStatistics takes NO charID (see ownership note) — safe. The
  //   JoinPVPQueue / LeavePVPQueue / AbyssalPVPEndGateActivation actions stay refused.
  declare({ service: "pvpFilamentMgr", method: "GetLeaderboard", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "GetCharacterStatistics", kind: "read", scope: "character", paths: ["call"] }),
  // R92 Phase-3 top-level WRITES — in-space services: sovereignty-hub config +
  // skyhooks (sovMgr), ESS bank link/unlink/unlock (essMgr), abyssal deadspace
  // deploy/gate activations (abyssalMgr), and the abyssal PvP queue/end-gate
  // (pvpFilamentMgr). Every one is confirm-gated at the BFF (a stray click or
  // stray POST cannot fire it) and Farmer is DOCKED, so none is live-exercisable
  // in this pass — reachability + refuses-without-confirm only. The abyssal +
  // pvp actions are all rejection/no-op stubs server-side (no runtime abyssal
  // content in this world): AbyssalEntranceDeployment/GateActivation/…, JoinPVPQueue
  // and AbyssalPVPEndGateActivation THROW an abyss/UserError; ClientIsReady and
  // LeavePVPQueue return null. The ESS bank writes resolve their solarSystemID
  // from the SESSION (getSystemIDFromSession) and return null.
  //
  // ⚠ EXTRA-CARE, NEVER FIRED LIVE: DestroySkyhooks / AcquireSkyhooks (destructive
  // sovereignty mutations) and RequestUnlockReserveBank (ISK payout) are reachable
  // + confirm-gated but never fired on the live world in the plumbing pass.
  //
  // ⚠ ARG-INJECTION — flagged, kept plumbed (server-side fix + QA later). Unlike
  // the ESS/abyssal/pvp writes (session-scoped or pure rejects), THREE sovMgr
  // writes take a CALLER-SUPPLIED id with NO session scope check and NO admin gate
  // at the handler: SetSovHubFuelAccessGroup(solarSystemID, groupID) writes the
  // fuel-access group of ANY system id; DestroySkyhooks(skyhookIDs) deletes ANY
  // skyhook by id; AcquireSkyhooks(skyhookIDs, groupID) reassigns ANY skyhook into
  // the SESSION's own corp/system. The brief's "admin -> 403" does NOT hold at the
  // handler level (there is no role check) — the confirm-gate + never-fire-live is
  // the only protection. Appended to docs/arg-injection-leak-handoff.md.
  declare({ service: "sovMgr", method: "SetSovHubFuelAccessGroup", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "sovMgr", method: "DestroySkyhooks", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "sovMgr", method: "AcquireSkyhooks", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "essMgr", method: "AttemptLinkToMainBank", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "essMgr", method: "AttemptLinkToReserveBank", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "essMgr", method: "RequestMainBankUnlink", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "essMgr", method: "RequestReserveBankUnlink", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "essMgr", method: "RequestUnlockReserveBank", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "abyssalMgr", method: "AbyssalEntranceDeployment", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "abyssalMgr", method: "AbyssalEntranceGateActivation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "abyssalMgr", method: "AbyssalGateActivation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "abyssalMgr", method: "AbyssalEndGateActivation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "abyssalMgr", method: "ClientIsReady", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "JoinPVPQueue", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "LeavePVPQueue", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "pvpFilamentMgr", method: "AbyssalPVPEndGateActivation", kind: "mutation", scope: "character", paths: ["call"] }),
  // fleetProxy (services/fleets/fleetProxyService.js). GetAvailableFleetAds() -> dict keyed by
  //   fleetID -> advert (the session-filtered public fleet-finder listing; empty when no open
  //   ads). GetMyFleetFinderAdvert() -> the SESSION's own fleet advert | null (see ownership
  //   note). Both read-only; the Apply/Add/Remove/Update advert WRITERS stay refused.
  declare({ service: "fleetProxy", method: "GetAvailableFleetAds", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "fleetProxy", method: "GetMyFleetFinderAdvert", kind: "read", scope: "character", paths: ["call"] }),
  // R93 Phase-3 top-level WRITES — misc utility across six services whose READS
  // were wired earlier (agentMgr R64 / petitioner R70 / industryManager R15 /
  // planetMgr + structureAssetSafety R71 / structureDirectory R63). Each is
  // confirm-gated at the BFF (a stray click or stray POST cannot fire it) and
  // Farmer is DOCKED, so the nav writes return not-in-space and NONE of the
  // consequential writes is live-exercisable in this pass — reachability +
  // refuses-without-confirm only.
  //
  //   • agentMgr nav/journal WRITES. RemoveOfferFromJournal drops the bound
  //     agent's declined offer; GotoLocation / WarpToLocation / WarpToAgentInSpace
  //     drive the ship toward a mission target (all return null; docked => the
  //     resolver finds no in-space target and no movement happens).
  declare({ service: "agentMgr", method: "RemoveOfferFromJournal", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "GotoLocation", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "WarpToLocation", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "agentMgr", method: "WarpToAgentInSpace", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //   • petitioner support WRITES. ⚠ EXTRA-CARE CreatePetition opens a support
  //     ticket (outward-ish) — in THIS stub world Handle_CreatePetition records an
  //     audit event and returns false (rejected), but it is confirm-gated + never
  //     fired live regardless. PetitionerChat posts a message (returns null),
  //     CancelPetition changes a ticket's state (returns null). The remaining
  //     petitioner writers (DeletePetition / ClosePetition / MarkAsRead / the
  //     rating writers) stay refused.
  declare({ service: "petitioner", method: "CreatePetition", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "petitioner", method: "PetitionerChat", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "petitioner", method: "CancelPetition", kind: "mutation", scope: "character", paths: ["call"] }),
  //   • industryManager.CompleteManyJobs — the BATCH delivery (grants products +
  //     marks each job delivered), the batch sibling of the already-allowed
  //     CompleteJob. Confirm-gated at the BFF (a batch delivery is exactly the kind
  //     of action a stray click should not fire across a whole job list).
  declare({ service: "industryManager", method: "CompleteManyJobs", kind: "mutation", scope: "character", paths: ["call"] }),
  //   • ⚠ EXTRA-CARE planetMgr.DeleteLaunch (destructive) — deletes a customs-office
  //     launch by id. deleteLaunch(launchID, session.characterID) scopes to the
  //     session character in the store. Reachable + confirm-gated but NEVER fired live.
  declare({ service: "planetMgr", method: "DeleteLaunch", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  //   • structureDirectory.SetStructureDescription — rewrites a structure's
  //     description. GUARDED: the handler calls canManageStructure(session, structure)
  //     and throws StructureManagementDenied for a structure the session cannot
  //     manage, so a foreign structureID cannot be re-described. Confirm-gated.
  declare({ service: "structureDirectory", method: "SetStructureDescription", kind: "mutation", scope: "character", paths: ["call"] }),
  //   • ⚠ EXTRA-CARE structureAssetSafety MOVE WRITES (consequential — they relocate
  //     assets). MovePersonalAssetsToSafety / MoveCorpAssetsToSafety create an
  //     asset-safety wrap from the session character's / session corp's assets in a
  //     system (owner resolved from the SESSION, not a caller-supplied id);
  //     MoveSafetyWrapToStructure delivers a wrap to a destination. All return null.
  //     Reachable + confirm-gated but NEVER fired live.
  declare({ service: "structureAssetSafety", method: "MovePersonalAssetsToSafety", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "structureAssetSafety", method: "MoveCorpAssetsToSafety", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "structureAssetSafety", method: "MoveSafetyWrapToStructure", kind: "mutation", scope: "character", paths: ["call"] }),
  // R94 Phase-3 top-level WRITES — fleet top-level (W-FLEETPROXY + W-FLEETMGR),
  // the LAST Phase-3 top-level writes batch (CLOSES Phase-3 top-level writes;
  // the 3 deferred PLEX writes aside). Eleven writes across three fleet services
  // whose seams were wired earlier (fleetProxy READS R69; fleetObjectHandler bind
  // R72 / bound reads R85). Each is confirm-gated at the BFF (a stray click or
  // stray POST cannot fire it) and Farmer is DOCKED + fleetless, so the fleet-
  // management writes return a not-in-fleet error and none is live-exercisable —
  // reachability + refuses-without-confirm only.
  //
  //   • fleetObjectHandler.CreateFleet — mints a NEW fleet for the session
  //     character (createFleetRecord(session), then binds it). Session-scoped;
  //     takes no caller id. Confirm-gated; NEVER fired live (it would actually
  //     create a fleet). The MachoBindObject bind was R72; the fleet BOUND writes
  //     are Phase-4/WB-FLEET, NOT this batch.
  declare({ service: "fleetObjectHandler", method: "CreateFleet", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  //   • fleetObjectHandler.Init — ⚠ THE OTHER HALF OF CREATING A FLEET, and
  //     without it CreateFleet is a no-op with a success answer. Verified live:
  //     CreateFleet alone returns ok, and the creator's own bound-fleet read then
  //     says FleetNotFound and the next Invite refuses for the same reason.
  //
  //     `createFleetRecord` (fleetRuntime.js) mints the record but adds NO member
  //     row and NO characterToFleet mapping; `initFleet` is what calls
  //     `fleet.members.set(...)` + `characterToFleet.set(...)` and makes the
  //     caller the boss. So a web client that can call CreateFleet but not Init
  //     can only ever build fleets nobody is in.
  //
  //     Session-scoped and takes no caller id: both args are optional (ship type
  //     and setup name, falling back to the session's own ship), and the fleet it
  //     initialises is resolved from the bound object the caller just minted, so
  //     it cannot be pointed at somebody else's fleet.
  declare({ service: "fleetObjectHandler", method: "Init", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  //   • fleetProxy fleet-finder WRITES (the mutators that sat on the SAME service
  //     as the R69 fleet-finder reads, refused since R69). ApplyToJoinFleet(fleetID,
  //     [autoAccept]) applies to a PUBLIC advertised fleet; AddFleetFinderAdvert
  //     (advertData) posts / RemoveFleetFinderAdvert() pulls the session fleet's
  //     public advert; UpdateAdvertInfo(numMembers, [allowedDiff]) edits it. The
  //     advert writes resolve the fleet from the SESSION (getSessionCharacterID),
  //     not a caller id. (⚠ ApplyToJoinFleet takes a caller-supplied fleetID — the
  //     TARGET fleet to apply to — but applying to a PUBLIC advert is the intended
  //     semantics, not a foreign-fleet mutation; see the R94 arg-injection note.)
  //     UpdateAdvertAllowedEntities / UpdateFleetAdvertWithNewLeader stay refused.
  declare({ service: "fleetProxy", method: "ApplyToJoinFleet", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetProxy", method: "AddFleetFinderAdvert", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetProxy", method: "RemoveFleetFinderAdvert", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetProxy", method: "UpdateAdvertInfo", kind: "mutation", scope: "character", paths: ["call"] }),
  //   • fleetMgr fleet-management WRITES. ForceLeaveFleet() removes the session
  //     char from its fleet; AddToWatchlist(charIDs, favorites) / RemoveFromWatchlist
  //     (charID, favorites) / RegisterForDamageUpdates(favorites) tune the session's
  //     own fleet watchlist. Each acts on the SESSION's fleet (session.fleetid), no
  //     caller-supplied fleetID. All return null; docked+fleetless => not-in-fleet.
  declare({ service: "fleetMgr", method: "ForceLeaveFleet", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetMgr", method: "AddToWatchlist", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetMgr", method: "RemoveFromWatchlist", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetMgr", method: "RegisterForDamageUpdates", kind: "mutation", scope: "character", paths: ["call"] }),
  //   • ⚠ EXTRA-CARE OUTWARD fleetMgr broadcasts. BroadcastToBubble / BroadcastToSystem
  //     send a message to every fleet member in the session char's bubble / system
  //     (sendBroadcast on session.fleetid). Reachable + confirm-gated but NEVER
  //     broadcast on the live world in this plumbing pass. The fleet is resolved
  //     from the SESSION (session.fleetid), not a caller id.
  declare({ service: "fleetMgr", method: "BroadcastToBubble", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fleetMgr", method: "BroadcastToSystem", kind: "mutation", scope: "character", paths: ["call"] }),
  // --- R70 plumbing sweep: character / account / support READS (no UI) --------
  //
  // Thirteenth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // SIXTEEN read-only pairs across THREE services (charUnboundMgr / petitioner /
  // the charMgr straggler), each grep-confirmed to have an existing TOP-LEVEL
  // Handle_* (charService.js super("charUnboundMgr"); petitionerService.js
  // super("petitioner") — a plain BaseService, no MachoBindObject; charMgrService.js
  // super("charMgr")). Never a new handler; every mutating sibling stays refused.
  //
  //   OWNERSHIP-SAFETY (handler read + verified LIVE as Farmer 140000005 on
  // 2026-07-22, flagged seams cross-checked against a FOREIGN charID / second
  // session — R63's lesson: a "My"/"safe" hint is not a guarantee):
  //   • charUnboundMgr.GetCharacterInfo(charID) delegates to Handle_GetCharacterToSelect,
  //     which REJECTS a charID not on the requesting account (characterBelongsToAccount
  //     -> returns null). So it answers the account's OWN character's selection data
  //     (which does include balance — the account's own) or null; a FOREIGN charID
  //     returns null, never that character's private data. The PUBLIC identity read is
  //     the already-wired charMgr.GetPublicInfo/GetPublicInfo3; this is the account-scoped
  //     one. Live: Farmer's own id returned Farmer's sheet; a foreign id (Test Two)
  //     returned null. Account-scoped, safe.
  //   • charUnboundMgr.GetCharacterLockType() -> null (a stub in this world) and
  //     GetCohortsForUser() -> {type:"list", items:[]} (a stub) read NO per-entity store
  //     and take no charID — nothing to leak. GetNumCharacters() counts the SESSION
  //     account's own characters (characterBelongsToAccount), account-scoped.
  //   • charMgr.GetRecentShipKillsAndLosses derives charId from the SESSION
  //     (session.characterID), and its args are [limit, startKillID] — PAGINATION, NOT a
  //     charID. listKillmailsForCharacter reads the session character's own kills+losses
  //     index; a caller cannot request a foreign character's killboard. Live: empty for
  //     Farmer (a real "no recent kills/losses" state). Session-scoped, safe.
  //   • petitioner is a STUB support service: every read returns constant/empty data with
  //     no per-entity store lookup, so no foreign-id path exists. GetMyPetitionsEx /
  //     GetUnreadMessages / GetPetitionMessages(petitionID) all return buildList([])
  //     regardless of args — a foreign petitionID yields the SAME empty list, never
  //     another ticket's messages. GetCategories -> [], GetCategoryHierarchicalInfo ->
  //     4 empty dicts, MayPetition -> -4 (disabled), IsZendeskEnabled -> true.
  //   • ⚠ petitioner.GetZendeskJwtLink is treated as a CREDENTIAL by contract: the decoder
  //     passes the string through and NEVER logs it, never caches it cross-session. In
  //     THIS world the handler returns a plain PUBLIC help-center URL
  //     (support.eveonline.com/hc/en-us/requests/new, or .../requests/<ticketID> when a
  //     ticketID kwarg is supplied) — NOT an actual signed JWT, and it carries no session-
  //     private secret. It is not caller-identity-derived beyond an optional ticket number
  //     that only forms a public URL path. Still handled token-safe (no logging) so the
  //     shape holds if a real signed link ever replaces the stub.
  //
  // charUnboundMgr (services/character/charService.js). Char-select + creation reads.
  // GetNumCharacters() -> int (count of the session account's characters).
  declare({ service: "charUnboundMgr", method: "GetNumCharacters", kind: "read", scope: "account", paths: ["call"] }),
  // GetCharacterInfo(charID) -> buildKeyVal char-selection data (unreadMailCount,
  //   characterID, corporationID, allianceID|null, stationID, solarSystemID, regionID,
  //   raceID/bloodlineID/ancestryID, skillPoints, shipTypeID, securityStatus, balance,
  //   createDateTime/startDateTime/skillQueueEndTime(long), ...) | null for a foreign/
  //   unknown charID. Account-scoped (see ownership note). ids stay data (R7d); longs bigint.
  declare({ service: "charUnboundMgr", method: "GetCharacterInfo", kind: "read", scope: "account", paths: ["call"] }),
  // GetCharacterLockType() -> null (stub); GetCohortsForUser() -> {type:"list", items:[]}
  //   (stub); both empty-by-design, plumbed for when the data lands.
  declare({ service: "charUnboundMgr", method: "GetCharacterLockType", kind: "read", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "GetCohortsForUser", kind: "read", scope: "account", paths: ["call"] }),
  // The char-CREATION helpers (config/validation, no character data).
  // GetValidRandomName(raceID) -> a bare name STRING; ValidateNameEx(name) -> an int
  //   validation code; GetQAStarterSystemIDs() -> a bare list of starter systemIDs.
  //   Every mutating charUnboundMgr sibling (CreateCharacterWithDoll, DeleteCharacter,
  //   PrepareCharacterForDelete, SelectCharacterID's siblings, the Update* writers) stays
  //   refused; a test names the destructive ones.
  declare({ service: "charUnboundMgr", method: "GetValidRandomName", kind: "read", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "ValidateNameEx", kind: "read", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "GetQAStarterSystemIDs", kind: "read", scope: "account", paths: ["call"] }),
  // The char-creation PICKER data, for the web client's create-character screen.
  // GetCharCreationInfo() -> {type:"dict"} of {races: [{raceID, raceName, shipTypeID,
  //   shipName}], bloodlines: [{bloodlineID, bloodlineName, raceID, corporationID}]} —
  //   the world's OWN characterCreationRaces / characterCreationBloodlines tables. It
  //   takes no args, reads no session and touches no character record, so it is the
  //   same class of config read as GetQAStarterSystemIDs above.
  //   ⚠ This is the AUTHORITATIVE list: CreateCharacterWithDoll derives race, starter
  //   corp, station and rookie ship from the BLOODLINE, so a picker that offered a
  //   bloodline this read does not name would be offering one the writer cannot honor.
  //   (Ancestries have no table in this world — ancestryID is stored verbatim and never
  //   validated — so the web client sources those from the SDE, not from here.)
  declare({ service: "charUnboundMgr", method: "GetCharCreationInfo", kind: "read", scope: "account", paths: ["call"] }),
  // petitioner (services/support/petitionerService.js — a plain BaseService stub). Eight
  // read-only pairs; every one returns constant/empty data (see ownership note). The
  // WRITERS DeletePetition / ClosePetition / ClaimPetition / EscalatePetition / MarkAsRead /
  // the rating writers stay refused. (CreatePetition / PetitionerChat / CancelPetition are
  // allowlisted by the R93 WRITES batch — confirm-gated; CreatePetition never fired live.)
  // GetMyPetitionsEx() -> {type:"list", items:[]} (the session's own tickets; empty here).
  declare({ service: "petitioner", method: "GetMyPetitionsEx", kind: "read", scope: "character", paths: ["call"] }),
  // GetCategories() -> {type:"list", items:[]}; GetCategoryHierarchicalInfo() -> a 4-tuple
  //   of empty dicts. The petition category taxonomy (empty-by-design in this world).
  declare({ service: "petitioner", method: "GetCategories", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "petitioner", method: "GetCategoryHierarchicalInfo", kind: "read", scope: "character", paths: ["call"] }),
  // GetPetitionMessages(petitionID) -> {type:"list", items:[]} (a foreign petitionID
  //   yields the same empty list — no cross-ticket access). MayPetition(categoryID,
  //   oocCharacterID) -> -4 (petitioning disabled). IsZendeskEnabled() -> true.
  declare({ service: "petitioner", method: "GetPetitionMessages", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "petitioner", method: "MayPetition", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "petitioner", method: "IsZendeskEnabled", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "storeManager", method: "get_categories", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "storeManager", method: "get_offers", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "FastCheckoutService", method: "IsFastCheckoutEnabledForUser", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "FastCheckoutService", method: "GetOffersForUser", kind: "read", scope: "character", paths: ["call"] }),
  // ⚠ GetZendeskJwtLink() -> a support-link STRING. CREDENTIAL by contract: pass through,
  //   NEVER log/cache/cross-session-expose. Public help-center URL in this world (see note).
  declare({ service: "petitioner", method: "GetZendeskJwtLink", kind: "read", scope: "character", paths: ["call"] }),
  // GetUnreadMessages() -> {type:"list", items:[]} (the session's own unread support
  //   messages; empty here).
  declare({ service: "petitioner", method: "GetUnreadMessages", kind: "read", scope: "character", paths: ["call"] }),
  // charMgr straggler (services/character/charMgrService.js). GetRecentShipKillsAndLosses(
  //   limit, startKillID) -> {type:"list", items:[util.KeyVal killmail rows]} for the
  //   SESSION character (kills + losses), empty when none. Args are PAGINATION, not a charID
  //   (see ownership note). Each row: killID, killTime(long FILETIME), solarSystemID,
  //   victim*/final* entity ids (R7d, kept as data), iskLost/iskDestroyed (bigint-safe),
  //   warID, killBlob. R56/R58 reserved this for a later goal; R70 wires it. Every charMgr
  //   write + GetPrivateInfo + MachoResolveObject stay refused (the sweep still names them).
  declare({ service: "charMgr", method: "GetRecentShipKillsAndLosses", kind: "read", scope: "character", paths: ["call","bound"] }),
  // --- R71 plumbing sweep: Phase-1 DATA finisher — PI + asset-safety + strays --
  //
  // Fourteenth batch of the operator's plumbing sweep — reads made reachable +
  // decodable so a later goal builds UI cheaply; NO panel/tab/store slice ships.
  // EIGHT read-only TOP-LEVEL pairs across FOUR services, each grep-confirmed to
  // have an existing top-level Handle_* (planetMgrService.js super("planetMgr");
  // structureAssetSafetyService.js super("structureAssetSafety");
  // beyonceService.js super("beyonce"); shipService.js super("ship")). Never a new
  // handler; every mutating sibling stays refused (named in the sweep test below).
  // This CLOSES the Phase-1 top-level DATA reads.
  //
  //   ⚠⚠ structureDirectory.GetNearbyJumpBridges STAYS DELIBERATELY ABSENT — R63
  // LEAK category, verified in the handler (structureDirectoryService.js:612). Unlike
  // its wired sibling GetJumpBridgesWithMyAccess (:607 → buildJumpBridgeAccessPayload,
  // which PARTITIONS bridges by characterHasStructureService(session,…) into
  // hasAccessTo / hasNoAccessTo), GetNearbyJumpBridges applies NO access gate at all:
  // it lists EVERY non-destroyed Ansiblex in the world (filter is only
  // typeID === TYPE_ANSIBLEX_JUMP_BRIDGE && !destroyedAt) and returns, per bridge,
  // ownerID (owning corp), structureName (the owner's custom name), solarSystemID AND
  // destinationSolarsystemID — the private jump-link TOPOLOGY of rival corps'
  // infrastructure the session has no access to. That is the exact R38/R63 line
  // (GetStructures / GetMyCharacterStructures leaked rivals' operational state); the
  // owner+name+destination of a bridge you cannot use is more than a name+dot already
  // on the public map. Refused, and named in the sweep below. The access-SCOPED read
  // (GetJumpBridgesWithMyAccess, R63) is the safe way to read this.
  //
  //   OWNERSHIP-SAFETY (handler read + verified LIVE as Farmer 140000005 on
  // 2026-07-22; flagged seams cross-checked against a FOREIGN charID / second session
  // — R63's lesson: a "My"/"safe"/id-arg hint is not a guarantee):
  //   • planetMgr.GetPlanetsForChar(args, session) IGNORES args entirely and scopes to
  //     session.characterID (getCharacterRecord + planetRuntimeStore.listColoniesFor
  //     Character both take session.characterID). Despite the "ForChar" name it does
  //     NOT take a charID selecting another char's colonies — a foreign id in args is
  //     dead. GetMyLaunchesDetails is likewise session.characterID-scoped
  //     (listLaunchesForCharacter). Live: both empty for Farmer (a real "no colonies /
  //     no launches" state). Session-scoped, safe.
  //   • structureAssetSafety.GetItemsInSafetyForCharacter IGNORES args, scopes to
  //     session.characterID (listWrapsForOwner("char", session.characterID)).
  //     GetItemsInSafetyForCorp IGNORES args, scopes to session.corporationID
  //     (listWrapsForOwner("corp", session.corporationID)) — own corp only, never an
  //     arbitrary corpID. GetStructuresICanDeliverTo(solarSystemID) computes targets via
  //     getDeliveryTargetsForSession(session,…) and returns structures ONLY when the
  //     SESSION has active own char/corp wraps in that system; the arg is a system
  //     selector, not an ownership selector. Live: all empty for Farmer (no wraps).
  //     Session/corp-scoped, safe.
  //   • structureAssetSafety.GetWrapNames(wrapIDs) is a pure NAME-RESOLUTION lookup:
  //     wrapID -> wrapName string (a low-sensitivity label, default "Asset Safety Wrap
  //     <id>"), no operational field, no session. It takes arbitrary wrapIDs BY DESIGN
  //     (the retail client resolves ids it already holds); an unknown/foreign wrapID
  //     yields null. Config/lookup, low-risk — no private infrastructure state.
  //   • ship.GetShipConfiguration(args, session) reads SMB / fleet-hangar / corp-access
  //     BOOLEAN sharing flags. Its arg is a shipID (or session's active ship when
  //     arg-less), and _getShipConfiguration does NOT ownership-check a supplied shipID —
  //     so the BFF route deliberately calls it ARG-LESS, exposing only the SESSION's own
  //     active ship config (never a foreign shipID). Session-scoped at the bridge boundary.
  //   • beyonce.GetFormations returns STATIC formation-shape reference data (Diamond /
  //     Arrow point offsets), reading no session and no per-entity store — nothing to leak.
  //
  // planetMgr (services/planet/planetMgrService.js). The TWO top-level PI reads.
  // GetPlanetsForChar() -> CRowset[solarSystemID, planetID, typeID, numberOfPins,
  //   celestialIndex] of the SESSION character's colonies (empty for Farmer). ids as data.
  declare({ service: "planetMgr", method: "GetPlanetsForChar", kind: "read", scope: "character", paths: ["call","bound"] }),
  // GetMyLaunchesDetails() -> CRowset[launchID, solarSystemID, itemID, ownerID, planetID,
  //   status, launchTime(long FILETIME), x, y, z] of the SESSION character's customs-office
  //   launches (empty for Farmer). launchTime bigint; ids as data. (planetMgr.DeleteLaunch —
  //   destructive — is allowlisted by the R93 WRITES batch, confirm-gated + NEVER fired
  //   live; the GM* verbs stay refused.)
  declare({ service: "planetMgr", method: "GetMyLaunchesDetails", kind: "read", scope: "character", paths: ["call","bound"] }),
  // structureAssetSafety (services/structure/structureAssetSafetyService.js). FOUR reads.
  // (The three asset-safety MOVE mutators — MovePersonalAssetsToSafety /
  // MoveCorpAssetsToSafety / MoveSafetyWrapToStructure — are allowlisted by the R93
  // WRITES batch, confirm-gated + NEVER fired live; owner resolved from the SESSION.)
  // GetItemsInSafetyForCharacter() -> {type:"list", items:[util.KeyVal{solarSystemID,
  //   assetWrapID, wrapName, ejectTime(long), daysUntilCanDeliverConst, daysUntilAutoMove
  //   Const, nearestNPCStationInfo(KeyVal|null)}]} — the SESSION char's own wraps (empty).
  declare({ service: "structureAssetSafety", method: "GetItemsInSafetyForCharacter", kind: "read", scope: "character", paths: ["call"] }),
  // GetItemsInSafetyForCorp() -> the SAME wrap-list, CachedMethodCallResult-wrapped, for
  //   the SESSION corp (listWrapsForOwner("corp", session.corporationID)) — own corp only.
  declare({ service: "structureAssetSafety", method: "GetItemsInSafetyForCorp", kind: "read", scope: "character", paths: ["call"] }),
  // GetWrapNames(wrapIDs) -> {type:"dict", entries:[[wrapID, name|null], …]} — a name
  //   lookup (see ownership note); ids/names kept as data (R7d).
  declare({ service: "structureAssetSafety", method: "GetWrapNames", kind: "read", scope: "character", paths: ["call"] }),
  // GetStructuresICanDeliverTo(solarSystemID) -> [ {type:"list", items:[KeyVal{itemID,
  //   typeID, solarSystemID, itemName}]} | empty, stationInfo(KeyVal)|null ] — the
  //   SESSION's own deliverable structures in a system, only when own wraps exist there.
  declare({ service: "structureAssetSafety", method: "GetStructuresICanDeliverTo", kind: "read", scope: "character", paths: ["call"] }),
  // beyonce (services/ship/beyonceService.js). GetFormations() -> CachedMethodCallResult
  //   wrapping [["Diamond",[[x,y,z],…]], ["Arrow",[…]]] — static formation reference data.
  //   Every beyonce Cmd* mutator is the AUTOPILOT movement surface (separately allowed
  //   above), not part of this read-only batch.
  declare({ service: "beyonce", method: "GetFormations", kind: "read", scope: "character", paths: ["call","bound"] }),
  // ship (services/ship/shipService.js). GetShipConfiguration([shipID]) -> {type:"dict",
  //   entries:[[allowFleetSMBUsage,bool],[SMB_AllowFleetAccess,bool],[allowCorpSMBUsage,
  //   bool],[SMB_AllowCorpAccess,bool],[FleetHangar_AllowFleetAccess,bool],[FleetHangar_
  //   AllowCorpAccess,bool]]} — the ship's SMB / fleet-hangar sharing flags. The BFF route
  //   calls it ARG-LESS → the SESSION's own active ship (see ownership note). The write
  //   sibling ConfigureShip stays refused.
  declare({ service: "ship", method: "GetShipConfiguration", kind: "read", scope: "character", paths: ["call","bound"], argumentScope: Object.freeze({ index: 0, field: "shipid" }) }),
  // R72 PLUMBING sweep — the five GATEWAY-BIND reads (the Phase-2 prerequisites).
  // Unlike every prior read batch these do NOT return decodable rows; each returns
  // a BOUND-OBJECT HANDLE (a Moniker or an OID substruct) that a later Phase-2
  // bound-read batch dispatches methods on. Only the bind/gateway pair is wired
  // here — NO bound method (each bound read is its own Phase-2 batch with its own
  // R63 ownership check). Mirrors the invbroker/ship/agentMgr MachoBindObject
  // two-step already established (the OID is confined to the gateway; the BFF
  // holds an opaque boundHandle). CLOSES Phase-1 top-level reads.
  //
  // skillMgr2.GetMySkillHandler() -> Moniker("skillHandler", null, <charID>, null)
  //   — the gateway all RB-SKILL reads hang off. NOT a MachoBindObject: a GetXxx
  //   that returns a Moniker whose bindParams is the SESSION's own characterID
  //   (skillMgr2Service.js:8 reads session.characterID||charid||userid and IGNORES
  //   args). SESSION-DERIVED — a caller cannot steer it at another character's
  //   skills. Because it returns a Moniker (not an "N=" OID substruct) it rides the
  //   ordinary top-level /call seam, not the /bound/bind two-step; the Phase-2
  //   skills reads address service "skillHandler" (own, session-keyed).
  declare({ service: "skillMgr2", method: "GetMySkillHandler", kind: "read", scope: "character", paths: ["call"] }),
  // dogmaIM.MachoBindObject(bindParams, [nestedCall]) — binds the ship/location
  //   dogma manager; gateway for RB-DOGMA (GetAllInfo, …). buildBoundObjectResponse
  //   registers the caller's bindParameter against the OID, BUT every dogma bound
  //   read resolves the active ship from the SESSION (_getShipID(session),
  //   dogmaService.js:1089) and never consults getBoundObjectParams/currentBound
  //   ObjectID — so the registered param is inert for reads. EFFECTIVELY SESSION-
  //   SCOPED. (GetAllInfo stays REFUSED as a top-level pair — it is the undock
  //   bootstrap; only the bind is opened here.)
  declare({ service: "dogmaIM", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  // entity.MachoBindObject(bindParams, [nestedCall]) — binds an in-space entity;
  //   gateway for WB-ENTITY drone commands (Phase-4) + entity reads. The handler
  //   (entityService.js:25) IGNORES bindParams, mints a fresh boundId, and the
  //   bound Cmd* methods act on the SESSION's OWN in-space drones/scene. SESSION-
  //   SCOPED — no foreign OID is bound.
  declare({ service: "entity", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  // R102 PLUMBING sweep — WB-ENTITY: the 4 Phase-4 BOUND drone-command WRITES that
  // hang off the SAME entity.MachoBindObject bind (above). Reachable only via
  // confirm-gated BFF POST routes (the browser must send `confirm:true` or the
  // route refuses before any dispatch); CmdAbandonDrone — which PERMANENTLY DISOWNS
  // a flight of drones — carries an extra-explicit confirm message. Dispatched as
  // BOUND methods off entityBindSpec() (mirrors the R100 dogma-write two-step).
  //
  // ⚠ OWNERSHIP: all four resolve the acting ship + scene from the SESSION
  // (getShipStateForSession) and every command validates each caller-supplied
  // droneID against the session ship's control — droneRuntime rejects any drone
  // whose controllerID !== the session ship's itemID ("not currently under this
  // ship's control"). SESSION-SCOPED — a foreign droneID cannot be commanded. No
  // handoff-doc flag.
  declare({ service: "entity", method: "CmdReturnHome", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "entity", method: "CmdSalvage", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "entity", method: "CmdAbandonDrone", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "entity", method: "CmdReconnectToDrones", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // scanMgr.GetSystemScanMgr() -> a bound-object substruct for the SESSION's own
  //   system scan manager; gateway for RB-SCAN. Handler (scanMgrService.js:1534)
  //   calls _ensureSystemParity(session) then buildBoundObjectSubstruct("scanMgr",
  //   session) — the target is the session's CURRENT system, derived server-side.
  //   SESSION-DERIVED. Like GetMySkillHandler it is a GetXxx (not MachoBindObject),
  //   but it returns a real "N=" OID substruct so it DOES ride the /bound/bind
  //   two-step. (scanMgr also defines MachoBindObject; that is NOT wired.)
  declare({ service: "scanMgr", method: "GetSystemScanMgr", kind: "bind", scope: "character", paths: ["bind"] }),
  // fleetObjectHandler.MachoBindObject(bindParams, [nestedCall]) — binds the fleet
  //   object; gateway for RB-FLEET. ⚠ BINDS-ARBITRARY-OID (see the handoff doc):
  //   the handler (fleetObjectHandlerService.js:106) takes bindParams[0] as the
  //   fleetID (fallback session.fleetid) with NO membership check and stores it in
  //   the bound context; the Phase-2 bound reads honor it via
  //   _resolveFleetIDFromSession, and fleetRuntime.getWings/getMotd/
  //   getFleetComposition take a bare fleetID and return that fleet's roster with
  //   no gate. The BIND is a retail prerequisite so it is wired, but the Phase-2
  //   RB-FLEET bound reads off it MUST each get a hard R63 ownership check (or the
  //   bind must reject a foreign fleetID). Flagged in docs/arg-injection-leak-
  //   handoff.md. The BFF binds it session-scoped (no caller fleetID), but
  //   /api/bridge/call forwards args verbatim, so a browser could still bind a
  //   foreign fleetID directly — the leak lives on the bound read, not the bind.
  declare({ service: "fleetObjectHandler", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"], fleetScope: true }),
  // R73 PLUMBING sweep — the FIRST Phase-2 BOUND-READ batch: the 13 skill reads
  // (RB-SKILL) that hang off the R72 skill-handler gateway. skillMgr2.
  // GetMySkillHandler (allowlisted R72) returns Moniker("skillHandler", null,
  // <session charID>, null); because that is a Moniker (not an "N=" OID
  // substruct) the retail client addresses these reads on the ORDINARY top-level
  // /call seam with service string "skillHandler" — NOT a /bound/bind two-step.
  // "skillHandler" is a real registered service (skillHandlerService.js: class
  // SkillHandlerService extends SkillMgrService, this._name = "skillHandler"), so
  // serviceManager.lookup("skillHandler") resolves to a SkillMgrService instance
  // and dispatches these inherited Handle_* — the SAME handlers as skillMgr, but
  // under the distinct service name the moniker actually names. Wiring them here
  // (not on skillMgr) keeps skillMgr's browser surface exactly its one WRITE
  // (SaveNewQueue) and leaves every skillMgr read still refused.
  //
  // ⚠ OWNERSHIP (R63 + the 2026-07-22 arg-injection audit): every one of these 13
  // derives the character from the SESSION via SkillMgrService._getCharacterId ->
  // getCharacterIDFromSession(session) (session.characterID||charid||userid) and
  // NONE reads a caller-supplied charID from args. The two that DO read args —
  // CheckInjectionConstraints(itemID, qty) and GetDiminishedSpFromInjectors(
  // typeID, qty, nonDiminishing) — take an injector ITEM/TYPE id and counts, not a
  // character id, and CheckInjectionConstraints resolves the injector against the
  // SESSION's own items (throws if not owned). So a browser injecting a foreign
  // charID via /api/bridge/call cannot steer any of these at another character's
  // skills — verified live cross-account (Farmer vs Test Two). Own-skills-only; no
  // handoff-doc flag needed. Skills are PRIVATE (SP, queue, implants, attributes,
  // respec), so this session-scoping is the whole safety story for the batch.
  //
  // ⚠ READS ONLY. Every SP-SPENDING sibling on this same (inherited) surface —
  // SaveNewQueue/AbortTraining/InjectSkillpoints/InjectSkillIntoBrain/ExtractSkills/
  // PurchaseSkills/ApplyFreeSkillPoints*/Split/CombineSkillInjector — is
  // DELIBERATELY ABSENT under "skillHandler" too; only these 13 reads are opened.
  declare({ service: "skillHandler", method: "GetSkills", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetAllSkills", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetAttributes", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetSkillHistory", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetSkillChangesForISIS", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetRespecInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetFreeSkillPoints", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetBoosters", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetImplants", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "CheckInjectionConstraints", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetSkillPoints", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetDiminishedSpFromInjectors", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "GetSkillQueue", kind: "read", scope: "character", paths: ["call"] }),
  // R74 PLUMBING sweep — the SECOND Phase-2 BOUND-READ batch: the 11 RB-DOGMA
  // reads (ship / char / item dogma) that hang off the R72 dogma bind
  // (dogmaIM.MachoBindObject, allowlisted above). These ride the /bound/bind
  // two-step (the bind mints an "N=" OID handle; the reads dispatch as bound
  // methods on service "dogmaIM"), but EVERY one of these handlers resolves its
  // target from the SESSION and ignores the bound OID — dogmaService never reads
  // getBoundObjectParams/currentBoundObjectID for a read — so top-level and bound
  // dispatch return the SAME session-scoped data. The pair-granular allowlist is
  // shared by both seams, so these 11 are reachable either way; dogma being
  // session-scoped is what makes that safe.
  //
  // ⚠ OWNERSHIP (R63 + the 2026-07-22 arg-injection audit). /api/bridge/call
  // forwards args verbatim, so each read is checked under attacker-chosen args:
  //  - Session-derived (ignore any id in args): GetAllInfo (charID/shipID from
  //    session; args are only the char/ship/structure BOOL toggles), GetTargeters
  //    (spaceRuntime.getTargeters(session)), GetCharacterAttributes
  //    (_getCharacterRecord(session)), GetDroneSettingAttributes (voids args,
  //    session payload), GetLocationInfo ([session.userid, _getLocationID(session),
  //    0]). No id override.
  //  - Item reads that take a caller itemID but COERCE a foreign/unknown id to the
  //    SESSION'S OWN SHIP (never the foreign item): ItemGetInfo(itemID),
  //    QueryAllAttributesForItem(itemID), QueryAttributeValue(itemID, attrID),
  //    FullyDescribeAttribute(itemID, attrID, reason). _findInventoryItemContext
  //    (dogmaService.js:3462) rejects any item whose ownerID !== session charID
  //    (returns null), and _resolveItemAttributeContext (:4867) then falls back to
  //    the session's active ship — so a foreign itemID reads the caller's OWN ship,
  //    not the target's item. Own/scene data only.
  //  - GetLayerDamageValuesByItems([itemIDs]) has an EXPLICIT ownership guard
  //    (dogmaService.js:5440 `ownedByOther = ownerID>0 && ownerID!==charID &&
  //    locationID!==shipID`): a foreign item returns a ZEROED sentinel, never the
  //    target's real hp/damage. Own/scene data only.
  //  - GetRequiredSkillLevels(typeID) is STATIC public type metadata
  //    (getRequiredSkillRequirements(typeID) — no session, no owner) — same for
  //    everyone. Safe.
  // Verified live cross-account (Farmer 140000005 vs Test Two): injecting a
  // foreign itemID returns Farmer's own-ship data / a zeroed sentinel, never the
  // foreign item. No handoff-doc flag needed for this batch.
  //
  // ⚠ READS ONLY. Every dogma WRITE/action sibling (Activate/Deactivate/
  // SetModuleOnline/…/AddTarget/…/ChangeDroneSettings/InjectSkillIntoBrain/
  // InjectImplant/…) is either already gated elsewhere or stays DELIBERATELY
  // ABSENT; only these 11 reads are opened here.
  declare({ service: "dogmaIM", method: "GetAllInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "ItemGetInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetTargeters", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetDroneSettingAttributes", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetCharacterAttributes", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetRequiredSkillLevels", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetLayerDamageValuesByItems", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "QueryAllAttributesForItem", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "QueryAttributeValue", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "FullyDescribeAttribute", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "GetLocationInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // R100 PLUMBING sweep — WB-DOGMA batch A: the 11 Phase-4 BOUND WRITES (ship-
  // module ops) that hang off the SAME dogmaIM.MachoBindObject bind (allowlisted
  // above). Reversible-ish in-space actions — overload / stop-overload, nanite
  // module-repair, target-drop, and weapon-bank link/merge; no ISK, no permanent
  // asset destruction. Reachable via confirm-gated BFF POST routes (the browser
  // must send `confirm:true` or the route refuses before any dispatch). The pair-
  // granular allowlist is shared by the top-level and bound seams; these dispatch
  // as BOUND methods off dogmaBindSpec() (mirrors the R74 reads).
  //
  // ⚠ OWNERSHIP: the target-drop pair (RemoveTargets/ClearTargets) and the module
  // ops resolve their target from the SESSION (spaceRuntime.<op>(session, …) /
  // _startModuleRepair(session, itemID)); a caller itemID is looked up and the
  // space runtime validates it against the session ship. LinkWeapons /
  // MergeModuleGroups accept a caller-supplied shipID (args[0], falling back to
  // _getShipID(session)) — flagged in docs/arg-injection-leak-handoff.md for a
  // server-side session-scoping fix + QA (kept plumbed, confirm-gated).
  declare({ service: "dogmaIM", method: "RemoveTargets", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "ClearTargets", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "Overload", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "OverloadRack", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "StopOverload", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "StopOverloadRack", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "InitiateModuleRepair", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "InitiateModuleRepairMany", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "StopModuleRepair", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "LinkWeapons", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "MergeModuleGroups", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R101 PLUMBING sweep — WB-DOGMA batch B (CLOSES WB-DOGMA, 22/22): the 11
  // remaining Phase-4 BOUND WRITES — weapon-bank link/unlink/destroy, probe
  // launch, drone settings, and the char-brain implant/booster/skill ops. All
  // ride the SAME dogmaIM.MachoBindObject bind and dispatch as BOUND methods off
  // dogmaBindSpec(). Reachable via confirm-gated BFF POST routes (the browser must
  // send `confirm:true` or the route refuses before any dispatch); the destructive
  // / consumable ones (DestroyWeaponBank / InjectSkillIntoBrain / InjectImplant /
  // DestroyImplant / UseBooster) carry an extra-explicit confirm message.
  //
  // ⚠ OWNERSHIP: LaunchProbes / ChangeDroneSettings resolve ship+char from the
  // SESSION (args are the probe launcher moduleID+count / a drone-settings dict).
  // InjectSkillIntoBrain / InjectImplant / DestroyImplant / UseBooster act on the
  // SESSION char (_getCharID(session)); the caller supplies only item ids. The
  // weapon-bank quartet+destroy (PeelAndLink / UnlinkModule / LinkAllWeapons /
  // UnlinkAllModules / DestroyWeaponBank) accept a caller-supplied shipID (args[0],
  // falling back to _getShipID(session)) — same pattern as LinkWeapons /
  // MergeModuleGroups, flagged in docs/arg-injection-leak-handoff.md for a
  // server-side session-scoping fix + QA (kept plumbed, confirm-gated).
  declare({ service: "dogmaIM", method: "PeelAndLink", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "UnlinkModule", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "LinkAllWeapons", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "UnlinkAllModules", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "DestroyWeaponBank", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "LaunchProbes", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "ChangeDroneSettings", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "InjectSkillIntoBrain", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "InjectImplant", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "DestroyImplant", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "dogmaIM", method: "UseBooster", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R75 PLUMBING sweep — the THIRD Phase-2 BOUND-READ batch: the 8 RB-INV reads
  // (inventory items / bays / descriptors) that hang off the ALREADY-WIRED
  // invbroker bind (invbroker.MachoBindObject / GetInventory / GetInventoryFromId,
  // allowlisted since R3/R37). They dispatch as BOUND methods on service
  // "invbroker" against the inventory-MANAGER moniker
  // (Moniker("invbroker", (stationID, groupStation)) — the same handle TrashItems
  // uses); the pair-granular allowlist governs the bound seam exactly as the
  // top-level one (a bound-method call whose (service, method) is unlisted is
  // refused before dispatch — webGatewayInventoryDepth.test.js proves it).
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit — MANDATORY).
  // /api/bridge/call forwards args verbatim, so each id-taking read is judged
  // under attacker-chosen args, verified LIVE cross-account (Farmer 140000005 vs
  // Test Two 140000002). SPLIT VERDICT:
  //  - SESSION-SCOPED, SAFE (no id in args or an explicit owner guard):
  //    ListDroneBay / ListFighterBay VOID their args and read the SESSION's active
  //    ship bay (_listShipInventoryFlagContents → _getShipId(session)).
  //    GetAvailableTurretSlots reads the session's active-ship fitting snapshot,
  //    args ignored. GetItemDescriptor returns a STATIC blue.DBRowDescriptor
  //    schema (column names/typecodes) — no per-entity data at all.
  //    GetDamageForCrystals([itemIDs]) has an EXPLICIT owner guard
  //    (_getCrystalDamageRatioForItem: `Number(item.ownerID) !== characterID` →
  //    null), so a foreign crystal id is dropped, never its damage.
  //  - ARG-INJECTION LEAK, KEPT PLUMBED + FLAGGED (docs/arg-injection-leak-
  //    handoff.md — operator's flag-only decision; do NOT de-allowlist): GetItem /
  //    GetItems / GetContainerContents take a caller item/container id and build
  //    the row straight from the found record via _buildInventoryItemOverrides /
  //    _itemOverridesFromId, which copy the record's OWN ownerID/typeID/location/
  //    quantity with NO check against the session. findItemById / findShipItemById
  //    are not owner-scoped, and GetContainerContents' generic-container branch
  //    calls listContainerItems(null, containerID) (_getGenericContainerContents
  //    OwnerID returns null for a plain container) — an UNFILTERED contents read.
  //    So a foreign item/container id returns that entity's private descriptor /
  //    contents. The fix is a handler-layer ownership check (see the handoff doc);
  //    the pairs stay pre-plumbed so the web client can consume them once scoped.
  //
  // ⚠ READS ONLY. Every invbroker WRITE/mutator sibling (Add / MultiAdd /
  // MultiMerge / TrashItems / DestroyFitting / StackAll — those already listed are
  // fenced; DestroyItem / SetLabel / TrashItemsWithReason / MultiSplit /
  // DeliverToCorpHangar stay DELIBERATELY ABSENT) is unaffected; only these 8
  // reads are opened here.
  declare({ service: "invbroker", method: "GetContainerContents", kind: "read", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "invbroker", method: "GetItem", kind: "read", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "invbroker", method: "GetItems", kind: "read", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "invbroker", method: "ListDroneBay", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "ListFighterBay", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "GetItemDescriptor", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "GetAvailableTurretSlots", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "GetDamageForCrystals", kind: "read", scope: "character", paths: ["call","bound"] }),
  // R102 PLUMBING sweep — WB-INV: the 7 Phase-4 BOUND inventory WRITES off the SAME
  // invbroker inventory-MANAGER moniker (Moniker("invbroker", (stationID,
  // groupStation)) — the TrashItems handle) the R75 reads use. Label / fit / unfit
  // / container / corp-delivery ops. Reachable ONLY via confirm-gated BFF POST
  // routes (the browser must send `confirm:true` or the route refuses before any
  // dispatch); StripFitting — which UNFITS a whole ship — carries an extra-explicit
  // confirm message. Dispatched as BOUND methods on service "invbroker" against the
  // manager bind (mirrors the R75 reads; the pair-granular allowlist governs the
  // bound seam exactly like the top-level one).
  //
  // ⚠ OWNERSHIP / ARG-INJECTION: SetLabel permits character-owned items or an
  // assembled cargo container in a direct local session-corporation division
  // after a location-scoped Hangar Take check — SAFE. StripFitting resolves the
  // ship from the SESSION bound context
  // (_getShipInventoryRecord(session, boundContext)), takes no caller itemID —
  // SESSION-SCOPED. AssembleCargoContainer validates the session character,
  // docked location, personal hangar / owned docked-ship cargo or a direct local
  // corporation-office division with Hangar Take access, and container family
  // before mutating; BreakPlasticWrap resolves the wrap from the
  // bound context (retail calls it zero-arg on the wrap's own inventory) and
  // refuses anything that is not a plastic wrap the SESSION character owns
  // (throwWrappedUserError("ItemNotYours")) — SAFE. DeliverToCorpMember gates the
  // target on corp membership, the source bucket on the session corporation plus
  // canTakeFromOwnerLocation, and every item on ownerID === session corp — SAFE.
  // FitFitting (caller shipID → findCharacterShip scoped to the session char, but
  // FALLS BACK to findShipItemById(shipID) / a structure host — a foreign ship id
  // can slip the char scope) and DeliverToCorpHangar (caller itemIDs →
  // _findTransferSourceItem → findItemById with NO owner check, then
  // _moveSourceItemToDestination which does NOT verify sourceItem.ownerID against
  // the session) mutate a caller-supplied item/ship with NO session-ownership
  // gate — an ARG-INJECTION WRITE LEAK, kept plumbed + confirm-gated and FLAGGED
  // in docs/arg-injection-leak-handoff.md (server-side session-scoping fix + QA
  // later; operator flag-only, NOT de-allowlisted).
  declare({ service: "invbroker", method: "SetLabel", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "StripFitting", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "FitFitting", kind: "mutation", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "invbroker", method: "AssembleCargoContainer", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "WithdrawPlexFromVault", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "DepositPlexToVault", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "BreakPlasticWrap", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "invbroker", method: "DeliverToCorpHangar", kind: "mutation", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "invbroker", method: "DeliverToCorpMember", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R76 PLUMBING sweep — the FOURTH Phase-2 BOUND-READ batch: the 6 RB-CLONE reads
  // (jump-clone state / station+ship clones / structure clone count / install
  // price / install validator) on service "jumpCloneSvc". machoNet's serviceInfo
  // keys "jumpCloneSvc" as null (machoNetService.js:302) — session-global, NOT
  // station-keyed — exactly like "skillHandler" (R73). So although JumpCloneService
  // also defines Handle_MachoBindObject/MachoResolveObject (retail binds it once at
  // the char sheet, with an immediately-nested ValidateInstallJumpClone whose null
  // result the bind back-fills to []), the reads themselves ride the ORDINARY
  // top-level /call seam: "jumpCloneSvc" is a real registered service
  // (jumpCloneService.js: class JumpCloneService extends BaseService,
  // super("jumpCloneSvc")), so serviceManager.lookup dispatches these Handle_*
  // directly — NO /bound/bind two-step, and NO MachoBindObject pair is opened
  // (mirrors R73 skillHandler). Verified LIVE: heldTopLevelCall("jumpCloneSvc",…)
  // returns real rows.
  //
  // ⚠ OWNERSHIP (R63 + the 2026-07-22 arg-injection audit). /api/bridge/call
  // forwards args verbatim, but every one of these SIX handlers takes (args,
  // session) and forwards ONLY session to jumpCloneRuntime — the caller's args are
  // DROPPED server-side. The location filter is the SESSION's OWN docked location
  // (getCurrentDockedLocation(session) → session-derived station/structure), never
  // a caller-supplied id:
  //  - GetCloneState → buildCloneStatePayload(session): session.characterID only.
  //  - GetStationCloneState → buildStationCloneStatePayload(session): own clones
  //    filtered to getCurrentDockedLocation(session).locationID (the session's OWN
  //    docked station/structure), NOT a caller stationID.
  //  - GetShipCloneState → buildShipCloneStatePayload(session): session.shipid, own
  //    character.
  //  - GetNumClonesInPilotsStructure → getNumClonesInPilotsStructure(session):
  //    session.structureid || session.shipid — a bare count.
  //  - GetPriceForClone → getCurrentCloneServiceCost(session): the session's current
  //    docked location's clone-bay fee — a bare number.
  //  - ValidateInstallJumpClone → validateInstallJumpClone(session): the session's
  //    char + current docked location.
  // A browser injecting a foreign stationID/structureID/charID cannot steer any of
  // them at another character's clones — args never reach the runtime. Verified LIVE
  // cross-account (Farmer 140000005 vs Test Two 140000002): a foreign location/char
  // id returns FARMER's own clone state, never Test Two's. Own-clones-only; no
  // handoff-doc flag needed. Clones/implants are PRIVATE (SP-adjacent), so this
  // session-scoping is the whole safety story for the batch.
  //
  // ⚠ ValidateInstallJumpClone is a NON-MUTATING read-style validator: it reads the
  // clone count / skill limit / structure-service access and returns an ARRAY of
  // error labels (empty array = install allowed). It writes nothing (contrast the
  // mutating installCloneAtCurrentLocation, which it is merely a pre-check for).
  //
  // ⚠ READS ONLY. Every jumpCloneSvc WRITE/mutator sibling (InstallCloneInStation /
  // InstallCloneInStructure / CloneJump / DestroyInstalledClone / SetJumpCloneName /
  // OfferShipCloneInstallation / AcceptShipCloneInstallation /
  // CancelShipCloneInstallation / ResetLastCloneJumpTime) plus MachoBindObject /
  // MachoResolveObject stay DELIBERATELY ABSENT; only these 6 reads are opened.
  declare({ service: "jumpCloneSvc", method: "GetCloneState", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "GetStationCloneState", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "GetShipCloneState", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "GetNumClonesInPilotsStructure", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "GetPriceForClone", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "ValidateInstallJumpClone", kind: "read", scope: "character", paths: ["call"] }),
  // R77 PLUMBING sweep — the FIFTH Phase-2 BOUND-READ batch: the 7 RB-PI reads
  // (planetary-industry colony + resource geography) that bind to a planetID.
  // Retail addresses these on a Moniker: eveMoniker.GetPlanet(planetID) ->
  // Moniker("planetMgr", planetID) (client/.../eveMoniker.py:211), then calls
  // e.g. remotePlanet.GetFullNetworkForOwner(planetID, characterID). That is a
  // genuine BOUND two-step (planetMgr defines Handle_MachoBindObject /
  // MachoResolveObject and reuseBoundObjectForSession=true), so — unlike R73's
  // skillHandler / R76's jumpCloneSvc (session-global monikers that ride the
  // top-level /call seam) — these ride the /bound/bind seam off a
  // planetMgr.MachoBindObject bind, mirroring R74's dogmaIM bind. The BIND pair
  // is opened here as the gateway; the OID never leaves the gateway.
  //
  //   ⚠ WHY THE BIND IS NEEDED (not just top-level /call). Six of the seven reads
  // call _resolvePlanetID(args, session, {allowArgs:true}) and so ALSO accept the
  // planetID as args[0] — but TWO (GetResourceData, GetProgramResultInfo) use
  // {allowArgs:false} and can only recover the planetID from the SESSION bind
  // state (_planetMgrBindingPlanetID during the bind, bindingMap[currentBound
  // ObjectID] during a bound dispatch, or the persisted _planetMgrLastPlanetID
  // that MachoBindObject sets, planetMgrService.js:892). So the bind is a real
  // prerequisite for those two, and the batch dispatches all seven as bound
  // methods on the planetMgr handle (planetID passed explicitly where accepted).
  //
  //   ⚠ MachoBindObject is a READ-SAFE bind: it mints a handle keyed on a
  // planetID (public celestial geography — the same id GetPlanetsForChar already
  // returns) and reads NO colony data. It binds a caller-supplied planetID with
  // no ownership check, but a planetID is not private, so the bind itself leaks
  // nothing; the ownership question lives entirely on the reads below.
  declare({ service: "planetMgr", method: "MachoBindObject", kind: "bind", scope: "character", paths: ["bind"] }),
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit — MANDATORY, HIGH
  // SCRUTINY: PI colony layout — pins, extractors, routes, schematics — is PRIVATE
  // operational intel). /api/bridge/call forwards args verbatim, so each read is
  // judged under attacker-chosen planetID/ownerID, verified LIVE cross-account
  // (Farmer 140000005 owns colony planetID 40009077; probed from a SECOND session
  // test2 → Test Two 140000002). SPLIT VERDICT:
  //
  //  - SESSION-SCOPED or STATIC PUBLIC GEOGRAPHY — SAFE:
  //    • GetPlanetInfo(planetID): getPlanetMeta(planetID) is STATIC celestial
  //      geography (solarSystemID/typeID/radius/celestialIndex); the colony body it
  //      appends is planetRuntimeStore.getColony(planetID, session.characterID) —
  //      scoped to the SESSION char, NOT a caller ownerID. A foreign planetID
  //      returns public geography + the CALLER's own colony there (or none). Live:
  //      as Test Two, GetPlanetInfo(40009077) returned the planet geography with NO
  //      colony body (Test Two owns none) — never Farmer's colony.
  //    • GetPlanetResourceInfo(planetID): buildResourceInfoForPlanet — a per-planet
  //      resourceTypeID->quality dict from static resource geography; no colony, no
  //      session, no owner. Same for everyone.
  //    • GetResourceData(planetID-via-bind, {resourceTypeID,oldBand,newBand}): the
  //      per-planet resource DISTRIBUTION band bytes — static planet geography, no
  //      colony/owner read.
  //    • GetProgramResultInfo(planetID-via-bind, resourceTypeID, heads, headRadius):
  //      estimateProgramResult — a COMPUTED extractor-yield estimate (qty/cycleTime/
  //      numCycles) from the static resource field + caller-supplied head positions;
  //      reads no colony ownership. A rival learns only what a hypothetical extractor
  //      WOULD yield on public terrain, not any existing colony.
  //
  //  - ARG-INJECTION LEAK, KEPT PLUMBED + FLAGGED (docs/arg-injection-leak-
  //    handoff.md — operator's flag-only decision; do NOT de-allowlist):
  //    • GetFullNetworkForOwner(planetID, ownerID) — the "ForOwner" red flag is
  //      real. It calls planetRuntimeStore.getColony(planetID, ownerID) keyed on the
  //      CALLER-SUPPLIED (planetID, ownerID) with NO session check and returns THAT
  //      owner's FULL colony network (every pin with full detail — extractors,
  //      processors, storage contents, cycle times, schematics — plus links). Live:
  //      as Test Two, GetFullNetworkForOwner(40009077, 140000005) returned FARMER's
  //      complete 4-pin network. (Retail itself uses this cross-owner — planetSvc.py
  //      GetColonyForCharacter caches it under foreignColoniesByPlanet — but the
  //      full private layout is exactly the R63 line.) LEAK.
  //    • GetCommandPinsForPlanet(planetID) / GetExtractorsForPlanet(planetID) — both
  //      iterate planetRuntimeStore.listColoniesForPlanet(planetID) across ALL
  //      owners (no session filter) and return every owner's command-center /
  //      extractor summary (pinID, typeID, ownerID, lat/long). Live: as Test Two,
  //      both returned FARMER's pins on 40009077. Lower-sensitivity than the full
  //      network (position + owner of surface structures, which retail renders on
  //      the planet), but still cross-owner colony presence → FLAGGED alongside.
  //
  // ⚠ READS ONLY here. The planetMgr colony-op WRITE siblings (UserUpdateNetwork /
  // UserLaunchCommodities / UserTransferCommodities / UserAbandonPlanet) are
  // allowlisted by the R103 WB-PI block below; the GM* verbs plus
  // MachoResolveObject stay DELIBERATELY ABSENT. (planetMgr.DeleteLaunch —
  // destructive — was allowlisted by the R93 WRITES batch.)
  declare({ service: "planetMgr", method: "GetPlanetInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "GetPlanetResourceInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "GetResourceData", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "GetFullNetworkForOwner", kind: "read", scope: "character", paths: ["call","bound"], argumentScope: Object.freeze({ index: 1, field: "characterID" }) }),
  declare({ service: "planetMgr", method: "GetCommandPinsForPlanet", kind: "read", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "planetMgr", method: "GetExtractorsForPlanet", kind: "read", scope: "character", paths: ["call","bound"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "planetMgr", method: "GetProgramResultInfo", kind: "read", scope: "character", paths: ["call","bound"] }),
  // R103 PLUMBING sweep — WB-PI: the 4 Phase-4 BOUND colony-op WRITES that hang off
  // the SAME planetMgr.MachoBindObject(planetID) bind (allowlisted above, R77). The
  // browser sends the target planetID; the BFF binds it and dispatches these as
  // BOUND methods off planetBindSpec(planetID). Colony network edit / commodity
  // launch / commodity transfer / colony abandon. Reachable ONLY via confirm-gated
  // BFF POST routes (the browser must send `confirm:true` or the route refuses
  // before any dispatch); UserAbandonPlanet — which DESTROYS the colony — carries
  // an extra-explicit confirm message. FAST-MODE: none fired live (operator owns
  // EveJS); the handlers return a serialized colony / launch triple / null, carried
  // through the ack for a future PI UI to decode.
  //
  // ⚠ OWNERSHIP: the planetID is caller-supplied via the bind (_resolvePlanetID,
  // allowArgs:false → session._planetMgrLastPlanetID), BUT every write forces
  // ownerID = getSessionCharacterID(session) (UserAbandonPlanet →
  // abandonColony(planetID, session.characterID)). The colony operated on is always
  // (planetID, SESSION-char), so unlike the R77 READ leak #18-#20 —
  // GetFullNetworkForOwner took a caller-supplied ownerID and returned a FOREIGN
  // owner's colony — these writes CANNOT mutate or abandon another player's colony;
  // they only ever touch the caller's OWN colony on the chosen planet. Owner-gated,
  // so NOT the write realization of #18-#20 — no new handoff-doc flag.
  declare({ service: "planetMgr", method: "UserUpdateNetwork", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "UserLaunchCommodities", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "UserTransferCommodities", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "planetMgr", method: "UserAbandonPlanet", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R78 PLUMBING sweep — the SIXTH Phase-2 BOUND-READ batch: the 4 RB-CRIME reads
  // (client crimewatch states / own + any-char security status / sec-status
  // transaction history) on service "crimewatch". Retail obtains crimewatch as a
  // BOUND Moniker (CrimewatchService defines Handle_MachoBindObject /
  // MachoResolveObject and reuseBoundObjectForSession=true) — and "crimewatch" is
  // NOT in machoNet's serviceInfo table (machoNetService.js), so the retail CLIENT
  // cannot address it top-level; it binds first. BUT the gateway does not route via
  // serviceInfo: callServiceMethod dispatches serviceManager.lookup(service).
  // callMethod(...), and "crimewatch" IS a real registered service (crimewatchService
  // .js: class CrimewatchService extends BaseService, super("crimewatch"), auto-
  // registered by server/index.js loadServices directory scan). All FOUR handlers
  // resolve their target from the SESSION (or take a public charID / no args) and
  // depend on NO bound state, so they ride the ORDINARY top-level /call seam — NO
  // MachoBindObject pair is opened (mirrors R73 skillHandler / R76 jumpCloneSvc, NOT
  // R74/R77's two-step). Verified LIVE: heldTopLevelCall("crimewatch", …) returns
  // real values.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call
  // forwards args verbatim; each read judged under attacker-chosen args, verified
  // LIVE cross-account (Farmer 140000005 vs Test Two 140000002). ALL SESSION-SCOPED
  // or STATIC-PUBLIC — SAFE, no handoff-doc flag:
  //  - GetClientStates → crimewatchState.buildClientStatesForSession(session): the
  //    SESSION char's own combat timers, flagged-characters list and safety level;
  //    resolveSessionCharacterID(session) only, NO caller charID path.
  //  - GetMySecurityStatus → charID from session ONLY (session.characterID ||
  //    charid || userid); a caller-supplied charID in args is IGNORED. Returns the
  //    session char's own sec-status float.
  //  - GetCharacterSecurityStatus(charID) → the ONE read that takes args[0] as a
  //    charID. It returns ONLY getCharacterRecord(charID).securityStatus — a public
  //    sec-status FLOAT (−10.0..+5.0, rendered on every EVE overview), NOT any
  //    private crimewatch state (no timers, kill rights, suspect/criminal flags).
  //    Public-by-design; a foreign charID returns that char's public sec status,
  //    which leaks nothing private. Live: as Test Two, GetCharacterSecurityStatus
  //    (140000005) returned Farmer's public sec float only.
  //  - GetSecurityStatusTransactions → takes NO args at all and returns buildList([])
  //    unconditionally (no sec-change history is persisted) — a legitimately EMPTY
  //    private-history read; nothing to steer or leak.
  //
  // ⚠ READS ONLY. Every crimewatch WRITE/mutator sibling (SetSafetyLevel) plus the
  // bind verbs (MachoBindObject / MachoResolveObject) and GetSafetyLevel stay
  // DELIBERATELY ABSENT; only these 4 reads are opened here.
  declare({ service: "crimewatch", method: "GetClientStates", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "crimewatch", method: "GetMySecurityStatus", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "crimewatch", method: "GetCharacterSecurityStatus", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "crimewatch", method: "GetSecurityStatusTransactions", kind: "read", scope: "character", paths: ["call"] }),
  // R79 PLUMBING sweep — the SEVENTH Phase-2 BOUND-READ batch: the small-service
  // TAIL — 8 reads across FOUR distinct bound services (wars / scan / PI-tax /
  // corp-station). Retail addresses each as a bound Moniker (warRegistry via
  // eveMoniker.GetWar keyed on owner; scanMgr via GetSystemScanMgr; planetOrbital
  // RegistryBroker + corpStationMgr via MachoBindObject) — but, as with R73/R76/R78,
  // every handler here resolves its target from the SESSION or from plain caller
  // args with NO bound-state dependency, and each is a real registered BaseService
  // (serviceManager.lookup dispatches it directly), so all 8 ride the ORDINARY
  // top-level /call seam (heldTopLevelCall(<svc>, <method>)); NO MachoBindObject pair
  // is opened. scanMgr's GetSystemScanMgr bind (R72) is a retail prerequisite already
  // wired but is NOT needed by these two reads (GetFullState/GetScanTargetID both
  // recover the system from the session directly). Verified LIVE:
  // heldTopLevelCall(<svc>, …) returns real values for every one.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call
  // forwards args verbatim; each read judged under attacker-chosen args, verified
  // LIVE cross-account (Farmer 140000005 / corp 98000001 vs Test Two 140000002 /
  // corp 98000000). SPLIT VERDICT:
  //
  //  SAFE (session-scoped or genuinely public):
  //   - scanMgr.GetFullState → args IGNORED; returns the session's OWN system signal-
  //     tracker state via _getSystemID(session) (empty [dict×4] when no system).
  //     Live: Farmer docked → an all-empty full-state; an injected foreign systemID
  //     is impossible (no system arg exists).
  //   - scanMgr.GetScanTargetID(siteID) → the SYSTEM is session-derived; siteID is a
  //     site id within the session's OWN system (no foreign-system path).
  //   - warRegistry.GetWars([ownerID]) → PUBLIC per-owner war declarations (the same
  //     data class as warsInfoMgr.GetWarsByOwnerID wired R66; reward / allies /
  //     openForAllies are public war-report fields). A foreign ownerID returns that
  //     owner's PUBLIC war list only. Live: Farmer's corp is in no war → empty dict;
  //     injecting Test Two's corp 98000000 → also empty (neither is at war).
  //   - warRegistry.GetNegotiations → resolveWarEntityID(SESSION) ONLY; args are
  //     IGNORED → the session corp/alliance's own negotiations (empty this world).
  //   - warRegistry.IsAllianceOrCorpLocal → a CONSTANT (returns 1); no args, no session.
  //   - planetOrbitalRegistryBroker.GetTaxRate(orbitalID) → the customs-office tax-rate
  //     FLOAT everyone pays (public per-office); no session, no ownership check. Live:
  //     returns the corporation tax rate (default 0.05) for any orbital id.
  //
  //  ⚠ FLAGGED arg-injection leaks — kept pre-plumbed, NOT de-allowlisted (operator
  //  flag-only), documented in docs/arg-injection-leak-handoff.md:
  //   - warRegistry.GetWarNegotiation(warNegotiationID) → getNegotiationRecord(id)
  //     with NO session check; returns the negotiation's PRIVATE terms (iskValue of a
  //     surrender/ally offer, description, ownerID1/ownerID2, declaredBy/against,
  //     state, times) for ANY caller-supplied id. A surrender/ally offer is private
  //     between the warring parties. (No negotiation is seeded in this world — Farmer's
  //     corp is in no war — so the leak is a STATIC reading of the handler + an empty
  //     live probe, same confidence as the R72/R75/R77 handoff-doc addenda.)
  //   - corpStationMgr.DoStandingCheckForStationService(serviceID[, charID]) → args[1]
  //     is a caller-chosen charID that drives getCharacterEffectiveStanding(charID,
  //     stationOwner) + getCharacterRecord(charID).securityStatus; a foreign charID
  //     turns the read into a STANDING / SECURITY-GATE ORACLE for another character
  //     (pass → null, fail → a typed CustomNotify naming which threshold). Low
  //     sensitivity (sec status is public; the standing comparison is a boolean oracle,
  //     not the value) but UNOWNED — flagged.
  //
  // ⚠ READS ONLY here. The warRegistry negotiation verbs + SetOpenForAllies and
  // corpStationMgr.MoveCorpHQHere moved to the pairs list with the R99 batch;
  // scanMgr's probe/scan-control WRITES (SetProbeDestination / RequestScans /
  // DestroyProbe / …) moved to the pairs list with the R104 WB-SCAN batch below —
  // all confirm-gated at the BFF, never fired live. Still refused before dispatch:
  // planetOrbitalRegistryBroker.UpdateSettings / RevertOrbitalsToInterBus — plus each
  // service's MachoBindObject / MachoResolveObject (scanMgr's GetSystemScanMgr, R72,
  // stays the only scanMgr bind). Only these 8 reads are opened in THIS block.
  declare({ service: "scanMgr", method: "GetFullState", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "GetScanTargetID", kind: "read", scope: "character", paths: ["call","bound"] }),
  declare({ service: "warRegistry", method: "GetWars", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "warRegistry", method: "GetNegotiations", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "warRegistry", method: "GetWarNegotiation", kind: "read", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "IsAllianceOrCorpLocal", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "planetOrbitalRegistryBroker", method: "GetTaxRate", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpStationMgr", method: "DoStandingCheckForStationService", kind: "read", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 1, field: "characterID" }) }),
  // R104 PLUMBING sweep — WB-SCAN: the 9 Phase-4 BOUND probe/scan-control WRITES that
  // hang off the SAME scanMgr.GetSystemScanMgr bind (R72, allowlisted above). Unlike a
  // MachoBindObject bind, GetSystemScanMgr takes NO caller args — it always binds the
  // SESSION's OWN current-system scan manager (server-derived via _ensureSystemParity),
  // so the bind CANNOT be pointed at a foreign system. The BFF dispatches these as BOUND
  // methods off systemScanBindSpec() (dispatchBoundScanWrite in server.js). Reachable
  // ONLY via confirm-gated BFF POST routes (the browser must send `confirm:true` or the
  // route refuses before any dispatch); DestroyProbe — which destroys a launched probe —
  // carries an extra-explicit confirm message. FAST-MODE: none fired live (operator owns
  // EveJS; no server restart) — the handlers return null / a directional-scan list / a
  // recovered-probeID list, carried through the ack.
  //
  // ⚠ OWNERSHIP: the bind is session-scoped (no caller args → session's own system),
  // AND every handler resolves characterID = this._getCharacterID(session) and operates
  // on probeRuntimeState keyed on THAT characterID. The caller-supplied probeIDs
  // (SetProbeDestination / SetProbeRangeStep / DestroyProbe / RecoverProbes /
  // SetActivityState) only ever SELECT among the SESSION char's OWN probes —
  // getCharacterSystemProbes / removeCharacterProbes / synchronizeCharacterProbeGeometry
  // are all characterID-scoped, so a foreign probeID launched by another char simply
  // MISSES (returns null / an empty removed list). Probes are inherently session-scoped;
  // a caller cannot mutate or destroy another player's probes — no handoff-doc flag.
  declare({ service: "scanMgr", method: "SignalTrackerRegister", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "SetProbeDestination", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "SetProbeRangeStep", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "ConeScan", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "RequestScans", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "ReconnectToLostProbes", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "DestroyProbe", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "RecoverProbes", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "scanMgr", method: "SetActivityState", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // R80 PLUMBING sweep — Phase-2 bound-read batch, corpRegistry split A (member /
  // info core, 11 reads). Retail addresses these on a per-corp Moniker
  // (eveMoniker.GetCorpRegistry(corpID) -> Moniker("corpRegistry", corpID) ->
  // MachoBindObject), but — exactly like corpRegistry.GetCorporation (R37, listed
  // far above) — the eve.js handlers do NOT trust a bind param: every read resolves
  // its corp from resolveCorporationID(session) (session.corporationID), or, for the
  // two that call resolveBoundCorporationID (GetEveOwners / GetCorporation), from a
  // bound object that is UNSET here because corpRegistry.MachoBindObject is NOT
  // allowlisted — so it falls through to the session corp too. All 11 therefore ride
  // the ordinary top-level /call seam (heldTopLevelCall("corpRegistry", …)); NO
  // MachoBindObject pair is opened, so the browser cannot bind a FOREIGN corp.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit) — MAXIMUM SCRUTINY.
  // /api/bridge/call forwards args verbatim; each read judged under attacker-chosen
  // args and verified LIVE cross-account (Farmer 140000005 / corp 98000001 vs Test
  // Two 140000002 / corp 98000000). SPLIT VERDICT:
  //
  //  SESSION-CORP-SCOPED (SAFE — corp resolved from the session, args cannot
  //  redirect it to a foreign corp; foreign memberIDs simply miss the session
  //  corp's member table):
  //   - GetMembersPaged(page)        → resolveCorporationID(session); args[0] is a
  //     PAGE number, never a corpID.
  //   - GetMembersByIds([memberIDs]) → session corp; each id looked up in the SESSION
  //     corp only (getCorporationMember(sessionCorp, id)); a foreign id → dropped.
  //     Live: injecting Test Two's member 140000002 as Farmer → empty list.
  //   - GetMember(memberID)          → session corp; a foreign memberID → null.
  //   - GetMemberTrackingInfo / …Simple → args IGNORED; the session corp's OWN member
  //     tracking (last-login FILETIME, locationID). ⚠ NOT role-gated in eve.js (retail
  //     gates it to directors) — but still OWN-corp only, so no foreign-corp leak.
  //   - GetTitles / GetLabels / GetCorporateContacts / GetBulletins → args IGNORED;
  //     the session corp's own title scheme / contact labels / contacts / bulletins.
  //   - GetEveOwners → resolveBoundCorporationID(session) with NO bind wired → session
  //     corp; name-resolution rows (ownerID/name/typeID/gender) for the caller's OWN
  //     corp members. Public-class data, own-corp scoped.
  //
  //  ⚠ FLAGGED arg-injection leak — kept pre-plumbed, NOT de-allowlisted (operator
  //  flag-only), documented in docs/arg-injection-leak-handoff.md:
  //   - GetInfoWindowDataForChar([charID]) → resolveCharacterID(session, args) takes
  //     args[0] as a CALLER-CHOSEN charID, derives that char's corp from
  //     getCharacterRecord(charID).corporationID, and returns corpID/allianceID/
  //     factionID/the char's corp title PLUS the foreign corp's title1..title16 NAMES.
  //     A foreign charID turns it into a cross-corp title-scheme oracle. Live: as
  //     Farmer, GetInfoWindowDataForChar(140000002) returned corp 98000000 and its
  //     title-scheme names. (corpID/allianceID/factionID/the char's own title are
  //     retail-public info-window fields; the full 16-title-name dump of the foreign
  //     corp is the sensitive part — flagged.)
  //
  // ⚠ READS ONLY. Every corpRegistry write/mutator sibling stays refused before
  // dispatch (Update/Create/Delete Member/Title/Label/Bulletin/Contact, share moves,
  // division-name edits, …), and corpRegistry.MachoBindObject / MachoResolveObject are
  // DELIBERATELY ABSENT — GetCorporation (R37) plus these 11 reads are the only
  // corpRegistry surface opened.
  declare({ service: "corpRegistry", method: "GetInfoWindowDataForChar", kind: "read", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 0, field: "characterID" }) }),
  declare({ service: "corpRegistry", method: "GetEveOwners", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMember", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMembersPaged", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMembersByIds", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMemberTrackingInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMemberTrackingInfoSimple", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetTitles", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetLabels", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetCorporateContacts", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetBulletins", kind: "read", scope: "character", paths: ["call"] }),
  // R81 PLUMBING sweep — Phase-2 bound-read batch, corpRegistry split B (shares /
  // applications / welcome mail, 12 reads). Same dispatch as split A: retail
  // addresses these on a per-corp Moniker (eveMoniker.GetCorpRegistry(corpID)), but
  // the eve.js handlers do NOT trust a bind param — every read resolves its corp (or
  // char) from resolveCorporationID(session) / resolveCharacterID(session, []). All 12
  // ride the ordinary top-level /call seam; corpRegistry.MachoBindObject is STILL NOT
  // allowlisted, so a browser cannot bind a FOREIGN corp.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call forwards
  // args verbatim; each read judged under attacker-chosen args and verified LIVE cross-
  // account (Farmer 140000005 / corp 98000001 vs Test Two 140000002 / corp 98000000).
  // SPLIT VERDICT:
  //
  //  SESSION-CORP / SESSION-CHAR-SCOPED (SAFE — corp/char resolved from the session,
  //  args cannot redirect it to a foreign entity):
  //   - GetSharesByShareholder([flag]) → corp = resolveCorporationID(session);
  //     shareholderID = (normalizeInteger(args[0],0) === 1 ? sessionCorp : sessionChar).
  //     ⚠ args[0] is a COMPANY-vs-PERSONAL 1/0 FLAG, NOT a caller shareholderID lookup
  //     key — a foreign id injected as args[0] does NOT become the shareholder; it
  //     just fails the ===1 test and falls to the session char. Despite the retail name
  //     this cannot read a foreign holder's shares. SAFE.
  //   - GetMemberIDsByQuery(query,…) → corp from session; args are a search spec applied
  //     WITHIN the session corp's member table. Cannot redirect the corp.
  //   - GetMemberIDsWithMoreThanAvgShares / GetPendingAutoKicks / GetNumberOfPotentialCEOs
  //     → args IGNORED; the session corp's own members / auto-kick queue / potential-CEO
  //     member ids.
  //   - GetApplications / GetOldApplications → args IGNORED; the session corp's own
  //     incoming applications (current / archived). ⚠ NOT role-gated in eve.js (retail
  //     gates these to directors) — but still OWN-corp only, so no foreign-corp leak.
  //   - GetMyApplications / GetMyOldApplications → resolveCharacterID(session, []); the
  //     SESSION char's own applications across corps (current / archived). Session-char
  //     scoped; args ignored.
  //   - GetAllianceApplications → args IGNORED; the session corp's own outgoing alliance
  //     applications.
  //   - GetCorpWelcomeMail → args IGNORED; the session corp's own welcome-mail string.
  //
  //  ⚠ FLAGGED arg-injection leak — kept pre-plumbed, NOT de-allowlisted (operator
  //  flag-only), documented in docs/arg-injection-leak-handoff.md:
  //   - GetShareholders([corpID]) → corporationID = normalizePositiveInteger(args[0],
  //     resolveCorporationID(session)). args[0] IS a caller-chosen corpID; a foreign
  //     corpID returns THAT corp's full shareholder ledger (shareholderID / corpID /
  //     share count per holder) with no session check. Corp shareholdings are private
  //     corp intel. Live: as Farmer, GetShareholders(98000000) returned corp 98000000's
  //     shareholder rows. (The list form is the unguarded one; GetSharesByShareholder,
  //     the single-record sibling, is correctly session-scoped — that asymmetry is the
  //     tell.)
  //
  // ⚠ READS ONLY. Every corpRegistry write/mutator sibling stays refused before dispatch
  // (InsertApplication / UpdateApplicationOffer / SetCorpWelcomeMail / MoveCompanyShares /
  // MovePrivateShares / PayoutDividend / DeleteAllianceApplication / …), and corpRegistry.
  // MachoBindObject / MachoResolveObject remain DELIBERATELY ABSENT.
  declare({ service: "corpRegistry", method: "GetShareholders", kind: "read", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 0, field: "corporationID" }) }),
  declare({ service: "corpRegistry", method: "GetSharesByShareholder", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMemberIDsByQuery", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMemberIDsWithMoreThanAvgShares", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetPendingAutoKicks", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetNumberOfPotentialCEOs", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMyApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetMyOldApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetOldApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetAllianceApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetCorpWelcomeMail", kind: "read", scope: "character", paths: ["call"] }),
  // R82 PLUMBING sweep — Phase-2 bound-read batch, corpRegistry split C (kills /
  // settings / checks / name suggestions, 11 reads — CLOSES corpRegistry at 34/34).
  // Same top-level dispatch as splits A/B: retail addresses corpRegistry on a per-corp
  // Moniker (eveMoniker.GetCorpRegistry(corpID)) but the eve.js handlers do NOT trust a
  // bind param — corp/char are resolved from resolveCorporationID(session) /
  // resolveCharacterID(session, []). corpRegistry.MachoBindObject is STILL NOT
  // allowlisted, so a browser cannot bind a FOREIGN corp.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call forwards
  // args verbatim; each read judged under attacker-chosen args and verified LIVE cross-
  // account (Farmer 140000005 / corp 98000001 vs Test Two 140000002 / corp 98000000).
  // SPLIT VERDICT:
  //
  //  SESSION-CORP / SESSION-CHAR-SCOPED (SAFE — corp/char from the session, args cannot
  //  redirect it to a foreign entity):
  //   - GetRecentKills / GetRecentLosses([limit, startKillID]) → corp =
  //     resolveCorporationID(session); args[0]/args[1] are a paging LIMIT + cursor, NOT
  //     a corpID. A browser can only ever read the SESSION corp's own killboard — it
  //     cannot even name a foreign corp. SAFE (tighter than retail's semi-public board).
  //   - GetAggressionSettings → resolveBoundCorporationID(session) (no bind wired →
  //     session corp); friendly-fire enable/disable schedule for the OWN corp.
  //   - GetStructureReinforceDefault / DoesMyCorpAcceptStructures / DoesCorpRestrictCorpMails
  //     → getCorporationRuntime(resolveCorporationID(session)); OWN-corp settings, args
  //     ignored (reinforce hour; two booleans).
  //   - CanLeaveCurrentCorporation → corp AND char both from the session
  //     (resolveCharacterID(session, []) IGNORES args); a [flag, errorCode, details] triple
  //     about the SESSION char's own ability to leave. Session-scoped.
  //   - CanBeKickedOut([charID]) → corp = resolveCorporationID(session); the member lookup
  //     getCorporationMember(sessionCorp, args[0]) is scoped to the SESSION corp, so a
  //     foreign charID that is not a member of the session corp just returns 0 (member
  //     null). Reveals only whether a char is a kickable member of the caller's OWN corp.
  //     SAFE.
  //   - GetSuggestedTickerNames → NO session/corp; a random 4-letter ticker generator.
  //     PUBLIC (no private data).
  //   - GetSuggestedAllianceShortNames([name]) → NO session/corp; deterministic short-name
  //     variants of a caller-supplied base name string. PUBLIC (no private data).
  //
  //  ⚠ FLAGGED arg-injection leak — kept pre-plumbed, NOT de-allowlisted (operator
  //  flag-only), documented in docs/arg-injection-leak-handoff.md:
  //   - CharGetAllyBaseCost([charID]) → getCharacterAllyBaseCost(resolveCharacterID(session,
  //     args)). args[0] IS a caller-chosen charID (fallback session char). The returned
  //     war-ally base cost is a deterministic function of that char's Diplomatic Relations
  //     skill level (baseCost × (1 + modifierPerLevel × skillLevel/100); baseCost and the
  //     modifier are public dogma constants), so a foreign charID leaks that char's private
  //     Diplomatic Relations skill level via the derived ISK figure. Low sensitivity (one
  //     skill level, an ISK number) but UNOWNED — flagged conservatively.
  //
  // ⚠ READS ONLY. Every corpRegistry write/mutator sibling stays refused before dispatch
  // (RegisterNewAggressionSettings / RegisterNewAcceptStructureSettings / RegisterNewCorp
  // MailRestrictionSettings / SetStructureReinforceDefault / DeclareWarAgainst / KickOut
  // Member / AddCorporation / …), and corpRegistry.MachoBindObject / MachoResolveObject
  // remain DELIBERATELY ABSENT. corpRegistry is now COMPLETE (34/34 reads).
  declare({ service: "corpRegistry", method: "GetRecentKills", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetRecentLosses", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetAggressionSettings", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetSuggestedTickerNames", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetSuggestedAllianceShortNames", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "GetStructureReinforceDefault", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DoesMyCorpAcceptStructures", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DoesCorpRestrictCorpMails", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "CanLeaveCurrentCorporation", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "CanBeKickedOut", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "CharGetAllyBaseCost", kind: "read", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 0, field: "characterID" }) }),
  // R83 PLUMBING sweep — Phase-2 bound-read batch, allianceRegistry split A (alliance
  // info / members / relationships, 8 reads). allianceRegistry is retail-bound to an
  // allianceID exactly like corpRegistry→corpID (eveMoniker.GetAllianceRegistry /
  // Moniker("allianceRegistry", allianceID) -> MachoBindObject). As with corpRegistry,
  // the eve.js handlers do NOT depend on a bound object: they resolve the alliance from
  // resolveAllianceIDFromArgs(args, session) (an explicit args[0] allianceID, else the
  // SESSION alliance) or resolveAllianceIDFromSession(session). All 8 ride the ordinary
  // top-level /call seam; allianceRegistry.MachoBindObject is NOT allowlisted, so a
  // browser cannot BIND a foreign alliance — but note that, unlike corpRegistry, most of
  // these DO accept an explicit args[0] allianceID. That is safe here only because the
  // data they expose is alliance-PUBLIC (identity, member corps, tenure), verified below.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call forwards
  // args verbatim; each read judged under attacker-chosen args and verified LIVE as
  // Farmer (140000005 / corp 98000001) injecting a foreign allianceID (99000000) and a
  // foreign charID/corpID (140000002 / 98000000). VERDICT — all 8 SAFE (PUBLIC or
  // session-alliance-scoped); no private-data leak, nothing flagged into the handoff doc:
  //
  //  PUBLIC (return only alliance-public fields even for an injected foreign allianceID —
  //  in EVE alliance identity, the member-corp roster and membership tenure are public):
  //   - GetAlliance / GetAlliancePublicInfo([allianceID?]) → buildAllianceKeyValPayload:
  //     allianceID / name / shortName / executor+creator corp / description / url /
  //     memberCount / sovereignty prime+capital info. All public info-panel fields.
  //   - GetRankedAlliances([maxLen]) → NO session; a public list of alliance identity
  //     rows (the alliance browser). Public by construction.
  //   - GetAllianceMembers([allianceID?]) → a Rowset of the alliance's member CORPORATIONS
  //     (corporationID / allianceID / chosenExecutorID / join FILETIME). Member corps are
  //     public.
  //   - GetEmploymentRecord([corporationID?]) → a corp's ALLIANCE history rowset
  //     (allianceID / startDate / deleted). args[0] is a corpID; corp alliance history is
  //     public. Falls back to the session alliance's single-row history when args[0] is
  //     not a known corp.
  //   - GetDaysInAlliance([allianceID?, corporationID?]) → an integer day count derived
  //     from the public membership join date; returns 0 unless the corp is actually a
  //     member of that alliance. Public/derived.
  //   - GetAllianceMembersOlderThan([allianceID?, minDays]) → a list of member corpIDs
  //     whose tenure ≥ minDays; derived from the same public membership+join data. Public.
  //
  //  SESSION-ALLIANCE-SCOPED (SAFE — alliance from the session only; args cannot redirect):
  //   - GetRelationships → resolveAllianceIDFromSession(session) IGNORES args entirely and
  //     returns the SESSION alliance's standings dict {ownerID -> relationship}. A browser
  //     can only ever read its own alliance's standings; empty {} when the session char's
  //     corp is alliance-less (Farmer's case — verified live).
  //
  // ⚠ READS ONLY. Every allianceRegistry write/mutator sibling stays refused before
  // dispatch (UpdateAlliance / SetRelationship / DeleteRelationship / CreateAlliance /
  // DeclareStandings…), and allianceRegistry.MachoBindObject / MachoResolveObject remain
  // DELIBERATELY ABSENT (the ownership control — no foreign alliance is bindable).
  declare({ service: "allianceRegistry", method: "GetAlliance", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetAlliancePublicInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetRankedAlliances", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetAllianceMembers", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetAllianceMembersOlderThan", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetDaysInAlliance", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetEmploymentRecord", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetRelationships", kind: "read", scope: "character", paths: ["call"] }),
  // R84 PLUMBING sweep — Phase-2 bound-read batch, allianceRegistry split B (contacts /
  // applications / bulletins / bills / sovereignty config, 7 reads). CLOSES allianceRegistry
  // (15/15). Same top-level seam as R83: allianceRegistry is retail-bound to an allianceID
  // (eveMoniker.GetAllianceRegistry -> MachoBindObject), but the handlers do NOT depend on a
  // bound object and allianceRegistry.MachoBindObject stays UN-allowlisted, so a browser
  // cannot BIND a foreign alliance. Unlike R83's split A (several of which accept an explicit
  // args[0] allianceID), EVERY read in this batch is STRICTLY SESSION-SCOPED and IGNORES args
  // — the alliance is resolved from resolveAllianceIDFromSession(session) (or, for
  // GetBillBalance, from the session corporationID / accountKey). There is no args path by
  // which a caller can redirect any of these to a foreign alliance.
  //
  // ⚠ OWNERSHIP / ARG-INJECTION (R63 + the 2026-07-22 audit). /api/bridge/call forwards args
  // verbatim; each read judged under attacker-chosen args and verified LIVE — as Test Two
  // (140000002 / corp 98000000, a MEMBER of Elysian 99000000) for the populated session shape,
  // and as Farmer (140000005 / corp 98000001, ALLIANCE-LESS) INJECTING a foreign allianceID
  // 99000000 (and charID/corpID 140000002 / 98000000). VERDICT — all 7 SAFE, session-scoped;
  // Farmer's injected 99000000 changes NOTHING (empty/zero every time — the handler never
  // reads args), so no foreign alliance's private contacts / applications / bulletins / bills
  // are reachable. Nothing flagged into the arg-injection handoff doc:
  //
  //  SESSION-ALLIANCE-SCOPED (alliance from the session ONLY; args cannot redirect):
  //   - GetAllianceContacts → getAllianceRuntime(resolveAllianceIDFromSession(session)).contacts
  //     -> a dict {contactID -> KeyVal(contactID / relationshipID / labelMask)}. The SESSION
  //     alliance's own standings-contact list; empty {} when alliance-less.
  //   - GetApplications → buildAllianceApplicationsIndexRowset(resolveAllianceIDFromSession(
  //     session)) -> an IndexRowset (keyed by corporationID) of the SESSION alliance's INCOMING
  //     corp applications (allianceID / corporationID / applicationText / state / FILETIME).
  //   - GetBulletins → getAllianceRuntime(resolveAllianceIDFromSession(session)).bulletins ->
  //     a list of packed bulletin rows (bulletinID / ownerID / create+edit FILETIME /
  //     editCharacterID / title / body / sortOrder) for the SESSION alliance.
  //   - GetBills → listUnpaidBillsForDebtor(resolveAllianceIDFromSession(session)) -> a list of the
  //     SESSION alliance's OWED bills (billID / billTypeID / amount / interest / debtor /
  //     creditor / due FILETIME / paid). Alliance financials, but only ever the OWN alliance's.
  //   - GetCapitalSystemInfo / GetPrimeTimeInfo → the SESSION alliance's sovereignty capital /
  //     prime-time config KeyVal (systemID + FILETIME validity / prime hour int). Alliance
  //     config; session-scoped.
  //   - GetBillBalance → the SESSION corp's wallet balance for its default account key
  //     (getCorporationWalletBalance(session.corporationID, session.corpAccountKey)); derives
  //     BOTH ids from the session and IGNORES args entirely. Returns 0 when corp-less.
  //
  // ⚠ READS ONLY. Every allianceRegistry write/mutator sibling stays refused before dispatch
  // (AddAllianceContact / AddBulletin / DeleteBulletin / SetPrimeHour / SetCapitalSystem /
  // PayBill / UpdateApplication…), and allianceRegistry.MachoBindObject / MachoResolveObject
  // remain DELIBERATELY ABSENT (the ownership control — no foreign alliance is bindable).
  declare({ service: "allianceRegistry", method: "GetAllianceContacts", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetApplications", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetBulletins", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetBills", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetBillBalance", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetCapitalSystemInfo", kind: "read", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "GetPrimeTimeInfo", kind: "read", scope: "character", paths: ["call"] }),
  // R85 PLUMBING sweep — the FINAL Phase-2 BOUND-READ batch: the 5 RB-FLEET reads
  // (roster / wings / MOTD / join-requests / composition) that hang off the R72
  // fleet bind (fleetObjectHandler.MachoBindObject, allowlisted above). This CLOSES
  // Phase-2 bound reads (111/111). These ride the /bound/bind two-step: the bind
  // mints an "N=" OID handle and the reads dispatch as bound methods on service
  // "fleetObjectHandler". Each handler resolves the fleetID via
  // _resolveFleetIDFromSession (fleetObjectHandlerService.js:35), which honors the
  // fleetID stored on the bound context by Handle_MachoBindObject.
  //
  // ⚠ OWNERSHIP (R63 + the 2026-07-22 arg-injection audit + the R72 fleet addendum):
  // ALL FIVE are FLAGGED as arg-injection leaks (docs/arg-injection-leak-handoff.md).
  // The bind (R72) is BINDS-ARBITRARY-OID — Handle_MachoBindObject takes bindParams[0]
  // as the fleetID with NO membership check — and each of these reads honors that
  // caller-bound fleetID with no gate: fleetRuntime.getFleetState/getWings/getMotd/
  // getJoinRequests/getFleetComposition (fleetRuntime.js:1159-1194) take a BARE fleetID
  // and return that fleet's roster (member charIDs, ship types, systems/stations),
  // wings/squads, MOTD, join-request roster, and composition — none calls
  // ensureFleetMembership (that gate guards only the fleet WRITES). The BFF binds the
  // session's OWN fleet (fleetBindSpec passes NO fleetID → session.fleetid), so
  // /api/bridge/bound-fleet does NOT leak; the leak is via /api/bridge/call forwarding
  // a foreign fleetID in args verbatim (server.js:281), exactly as for the R72 bind.
  // Kept pre-plumbed (operator flag-only decision); NOT de-allowlisted. The fix is a
  // hard membership check on the bind or on each read (see the handoff doc).
  //
  // ⚠ READS ONLY. Every fleet WRITE/mutator sibling on this same bound surface —
  // Init / CreateWing / DeleteWing / MoveMember / KickMember / MakeLeader / LeaveFleet /
  // DisbandFleet / SetMotdEx / Invite / SendBroadcast / … — stays refused before
  // dispatch (Phase-4). Only these 5 reads are opened.
  declare({ service: "fleetObjectHandler", method: "GetInitState", kind: "read", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "GetWings", kind: "read", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "GetMotd", kind: "read", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "GetJoinRequests", kind: "read", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "GetFleetComposition", kind: "read", scope: "character", paths: ["bound"], fleetScope: true }),
  // R87 Phase-3 top-level WRITES — notifications (W-NOTIF, 7) + calendar
  // (W-CAL, 7) + bookmarks (W-BM, 7), the "personal + org" writes batch (follows
  // the R86 mail pattern). Every one is CONFIRM-GATED at the BFF (a stray click /
  // stray POST refuses without confirm: true) and every one is SESSION / ACCESS
  // scoped — no arg a browser sends redirects the mutation at a FOREIGN entity:
  //
  //   • notificationMgr Mark*/Delete*/LogNotificationInteraction resolve the
  //     mailbox from the SESSION character (getSessionCharacterID); a group/id the
  //     session does not own is absent from its rows, so the write is a silent
  //     no-op. Delete{Group,All,}Notifications are the destructive trio.
  //   • calendarMgr Edit/Delete/Respond/UpdateParticipants all pass through
  //     access.canEditOrDeleteEvent(event, session) server-side — a foreign
  //     eventID is a permission error (CustomNotify), never a foreign mutation.
  //     Create{Corporation,Alliance}Event + UpdateEventParticipants are role /
  //     scope gated (a normal member is refused server-side — correct). DeleteEvent
  //     is destructive.
  //   • accessGroupBookmarkMgr folder/bookmark CRUD (reads were R65) resolves the
  //     folder via resolveFolderView against the SESSION character's access level
  //     and gates on canWriteFolder / canManageFolder / ACCESS_ADMIN — a foreign
  //     folderID is FolderAccessDenied. DeleteFolder / DeleteBookmarks are
  //     destructive. (BookmarkLocation — the in-space variant — stays OUT of slice;
  //     only BookmarkStaticLocation is wired.)
  //
  // ⚠ The destructive writes (Delete* notifications, DeleteEvent, DeleteFolder,
  // DeleteBookmarks) are reachable + confirm-gated but NEVER fired on the live
  // world in the plumbing pass. No arg-injection flagged: every write is
  // session/access-guarded server-side (audit 2026-07-22).
  declare({ service: "notificationMgr", method: "MarkGroupAsProcessed", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "MarkAllAsProcessed", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "MarkAsProcessed", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "DeleteGroupNotifications", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "DeleteAllNotifications", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "DeleteNotifications", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "notificationMgr", method: "LogNotificationInteraction", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "CreatePersonalEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "CreateCorporationEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "CreateAllianceEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "EditPersonalEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "EditCorporationEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "EditAllianceEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "DeleteEvent", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "SendEventResponse", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "calendarMgr", method: "UpdateEventParticipants", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "AddFolder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "UpdateFolder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "DeleteFolder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "BookmarkStaticLocation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "UpdateBookmark", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "DeleteBookmarks", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "accessGroupBookmarkMgr", method: "MoveBookmarksToFolderAndSubfolder", kind: "mutation", scope: "character", paths: ["call"] }),
  // R88 Phase-3 top-level WRITES — character (charMgr, 12) + charUnboundMgr (5),
  // the "character + social" writes batch (follows the R86/R87 pattern). LSC.SendMessage
  // was the social write until EveJS 0.12.8 dropped it from the web bridge contract.
  // Every one is CONFIRM-GATED at the BFF (a stray click / stray POST refuses
  // without confirm: true).
  //
  //   • charMgr Set*/Log*/Add/Delete/Block/Unblock/*Note resolve the acting
  //     character from the SESSION (sessionCharacterID) — the contact/block/note
  //     stores are keyed by the session character, so no browser arg redirects the
  //     mutation at a FOREIGN character's list. AddOwnerNote answers the new noteID;
  //     the rest answer null.
  //   • charUnboundMgr CancelCharacterDeletePrepare(charId) is guarded by
  //     session.userid (⚠ char-lifecycle — never fired live); ToggleValidation is a
  //     debug-only session flag (a normal session no-ops, returns true);
  //     CreateCharacterWithDoll (⚠ creates a whole character — never fired live)
  //     answers the new characterID.
  //   • ⚠ charUnboundMgr UpdateCharacterGender(charId,...) /
  //     UpdateCharacterBloodline(charId,...) take a CALLER-SUPPLIED charId and
  //     mutate that character record directly with no ownership check on the record
  //     write (only the session gender-mirror is account-scoped). These are
  //     creation-flow writes (a pre-birth doll) but the handler trusts the arg —
  //     WRITE-SIDE ARG-INJECTION, flagged in evejs-web-poc/docs/
  //     arg-injection-leak-handoff.md (server-side fix + QA later). Kept plumbed +
  //     confirm-gated.
  declare({ service: "charMgr", method: "SetCharacterDescription", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "SetActivityStatus", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "LogSettings", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "AddContact", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "DeleteContacts", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "EditContactsRelationshipID", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "BlockOwners", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "UnblockOwners", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "SetNote", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "AddOwnerNote", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "EditOwnerNote", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "charMgr", method: "RemoveOwnerNote", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // ⚠⚠ THE GM CONSOLE. slash.SlashCmd(command) runs this world's own chat
  // commands (services/chat/chatCommands.js) — /giveitem, /gmships, /gmweapons,
  // /giveskill, /npc, /heal, /suicide and ~150 more. It is ONE pair that opens
  // ALL of them, which is exactly the service-granular exposure the rest of this
  // list is written to avoid, so it is called out rather than slipped in:
  //
  //   • This is a DEV EMULATOR and the commands are the operator's own admin
  //     surface; eve.js itself applies no role gate to them.
  //   • The BFF route is CONFIRM-GATED and the browser cannot reach it through
  //     the generic /call seam (bridgeCallPolicy lists it as a write).
  //   • It exists because the web client had no way to stage test state — no
  //     ship, no ammo, no fittings — which blocked verifying whole features
  //     (ammo loading first among them) against anything but a hand-edited
  //     gamestore.
  //
  // A production-shaped deployment must NOT ship this pair.
  declare({ service: "slash", method: "SlashCmd", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "charUnboundMgr", method: "CancelCharacterDeletePrepare", kind: "mutation", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "ToggleValidation", kind: "mutation", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "CreateCharacterWithDoll", kind: "mutation", scope: "account", paths: ["call"] }),
  declare({ service: "charUnboundMgr", method: "UpdateCharacterGender", kind: "mutation", scope: "account", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "charUnboundMgr", method: "UpdateCharacterBloodline", kind: "mutation", scope: "account", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  // R89 Phase-3 top-level WRITES — the FINANCIAL cluster (ISK / LP / insurance /
  // bounty + kill rights), 15 pairs across account (3), LPSvc (3), LPStoreMgr (2),
  // insuranceSvc (2), bountyProxy (3) and killRightMgr (2). Follows the R86–R88
  // pattern. ⚠⚠ EVERY one of these SPENDS/TRANSFERS ISK or LP or affects a kill
  // right, so every BFF route is CONFIRM-GATED and NONE is ever fired on the live
  // world in the plumbing pass — allowlist landing is proven only via a call the
  // server refuses for another reason (no target / no funds / no live session).
  //
  //   • account.GiveCash / GiveCashFromCorpAccount / SetContactCost: the FUNDING
  //     SOURCE is always resolved from the SESSION — GiveCash debits
  //     session.characterID; GiveCashFromCorpAccount debits the session's corp
  //     wallet (resolveSessionCorporationID) with the division key only choosing a
  //     division WITHIN that corp. The caller picks destination + amount, never a
  //     foreign source. No foreign-source arg-injection.
  //   • LPSvc.TransferLPFromMyWalletToOtherCorp / TransferLPFromMyCorpWalletToOtherCorp
  //     resolve the source from the SESSION (character wallet / session.corporationID
  //     with a corp-role check); args[0] is the RECEIVER corp, args[1] the LP issuer
  //     namespace — not the source. ExchangeConcordLP is a stub. No foreign source.
  //   • LPStoreMgr.TakeOfferForCharacter spends the SESSION char's LP (corpID selects
  //     the STORE, not the funding wallet); TakeOfferForCorporation is a stub.
  //   • insuranceSvc.InsureShip / UnInsureShip: premium debited from the session;
  //     itemID is the ship to (un)insure.
  //   • bountyProxy.AddToBounty debits the session char's wallet (target is the
  //     bounty subject); SellKillRight / CancelSellKillRight list/withdraw a kill
  //     right the session owns.
  //   • killRightMgr.ActivateKillRight / BuyKillRight act on the session character
  //     (activateOwnedKillRight / buyKillRight fund from session.characterID).
  //
  // No caller-supplied FOREIGN source was found on any of the 15 — every financial
  // debit is session-scoped (see arg-injection-leak-handoff.md note; nothing to add).
  declare({ service: "account", method: "SetContactCost", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "account", method: "GiveCash", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "account", method: "GiveCashFromCorpAccount", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "ExchangeConcordLP", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "TransferLPFromMyWalletToOtherCorp", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "LPSvc", method: "TransferLPFromMyCorpWalletToOtherCorp", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "LPStoreMgr", method: "TakeOfferForCharacter", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "LPStoreMgr", method: "TakeOfferForCorporation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "insuranceSvc", method: "InsureShip", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "insuranceSvc", method: "UnInsureShip", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "bountyProxy", method: "AddToBounty", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "bountyProxy", method: "SellKillRight", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "bountyProxy", method: "CancelSellKillRight", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "killRightMgr", method: "ActivateKillRight", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "killRightMgr", method: "BuyKillRight", kind: "mutation", scope: "character", paths: ["call"] }),
  // R90 Phase-3 top-level WRITES — ship + fighter IN-SPACE ops (W-SHIP 14 +
  // W-FIGHTER 9). Follows the R86–R89 pattern. Every BFF route is CONFIRM-GATED
  // and Farmer is DOCKED, so most of these return a not-in-space error and are
  // NOT live-exercisable; the batch is verified for reachability + refuses-
  // without-confirm only. ⚠ EXTRA-CARE (never fired live even where reachable):
  // ship.Eject / ship.SafeLogoff (change session state), ship.Jettison /
  // ship.Drop (dump cargo to space — could lose items) and
  // fighterMgr.CmdAbandonFighter (abandons a fighter).
  //
  //   • Every ship write resolves the ACTIVE ship / capsule from the SESSION
  //     (this._getShipID(session) / ejectSession(session) /
  //     getActiveShipRecord(session.characterID)). AssembleShip / FitShips list
  //     the packaged ships by session characterID (findCharacterShip / the
  //     char-scoped multifit lister — ownership-checked). The itemID/objectID-
  //     taking ops (Scoop / ScoopToFleetHangar / ScoopToMobileDepotHold /
  //     Jettison / LaunchFromShip / LaunchFromContainer / Drop) act on space
  //     objects near the session's ship
  //     and the underlying helpers gate on proximity / owner — no caller-supplied
  //     FOREIGN ship is boarded or mutated. No new arg-injection flag.
  //   • Every fighterMgr write resolves the controller HOST from the SESSION
  //     (_getFighterControllerHost(session)) and validates each fighter against
  //     that host + session before moving it; a fighterID the host does not own
  //     is a no-op. Session-scoped, no foreign mutation.
  declare({ service: "ship", method: "Eject", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "LeaveShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "BoardStoredShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "StoreVessel", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "AssembleShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "FitShips", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "ConfigureShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "Scoop", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "ScoopToFleetHangar", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "ScoopToMobileDepotHold", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "Jettison", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "LaunchFromShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "LaunchFromContainer", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "Drop", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "ship", method: "SafeLogoff", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  // The station-services "Board my Corvette" write. Fully session-scoped like
  // the W-SHIP batch above: Handle_CreateNewbieShip resolves the character and
  // docked station from the SESSION (its two optional args are logging-only),
  // refuses when not docked (MustBeDocked) or already in a corvette
  // (AlreadyInNewbieShip), and boardRookieShipForSession spawns/repairs/fits
  // the race corvette in the session's OWN hangar — no caller-supplied foreign
  // id is honored. CONFIRM-GATED at the BFF (POST /api/bridge/ship/board-corvette).
  declare({ service: "dogmaIM", method: "CreateNewbieShip", kind: "mutation", scope: "character", paths: ["call","bound"] }),
  declare({ service: "fighterMgr", method: "LoadFightersToTube", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "UnloadTubeToFighterBay", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "LaunchFightersFromTubes", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "RecallFightersToTubes", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "ExecuteMovementCommandOnFighters", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "CmdActivateAbilitySlots", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "CmdDeactivateAbilitySlots", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "CmdAbandonFighter", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "fighterMgr", method: "CmdScoopAbandonedFighterFromSpace", kind: "mutation", scope: "character", paths: ["call"] }),
  // R95 Phase-4 top-level WRITES — the FIRST Phase-4 batch: skills (WB-SKILL) +
  // clones (WB-CLONE) + safety (WB-CRIME), 17 writes across the SAME three
  // session-scoped services the R73/R76/R78 reads opened — "skillHandler",
  // "jumpCloneSvc", "crimewatch". Each dispatches on the ORDINARY top-level /call
  // seam (heldTopLevelCall(<svc>, <method>)); NO MachoBindObject two-step — these
  // WRITES ride exactly the same seam their sibling reads proved. Every handler
  // derives the character from the SESSION (this._getCharacterId(session) /
  // session.characterID); none accepts a caller-supplied charID that steers a
  // FOREIGN character's skills/clones/safety — the id args they DO take (injector
  // itemID, jumpCloneID, safety level) are resolved against the session's OWN
  // records (findItemById / updateCharacterRecord(session charID) / the session's
  // own clone list), so a foreign id simply misses ("not found"), never mutates
  // another char. Each is CONFIRM-GATED at the BFF (requireWriteConfirmation);
  // the destructive/financial ones (ExtractSkills, InjectSkillIntoBrain,
  // InstallCloneInStation/Structure, CloneJump, DestroyInstalledClone) are
  // reachable + refused-without-confirm only — NEVER fired on the live world in
  // this plumbing pass. Every Handle_* grep-confirmed to exist.
  //
  // WB-SKILL (8) — skillMgrService.js Handle_* inherited under "skillHandler".
  declare({ service: "skillHandler", method: "CharStartTrainingSkill", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "AbortTraining", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "ApplyFreeSkillPoints", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "ExtractSkills", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "InjectSkillpoints", kind: "mutation", scope: "character", paths: ["call"] }),
  // stock 261130.2 admits skillHandler.RespecCharacter: SP respec on the held pilot only.
  declare({ service: "skillHandler", method: "RespecCharacter", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "SplitSkillInjector", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "CombineSkillInjector", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "skillHandler", method: "InjectSkillIntoBrain", kind: "mutation", scope: "character", paths: ["call"] }),
  // WB-CLONE (8) — jumpCloneService.js Handle_* on "jumpCloneSvc".
  declare({ service: "jumpCloneSvc", method: "InstallCloneInStation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "InstallCloneInStructure", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "CloneJump", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "DestroyInstalledClone", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "SetJumpCloneName", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "OfferShipCloneInstallation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "AcceptShipCloneInstallation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "jumpCloneSvc", method: "CancelShipCloneInstallation", kind: "mutation", scope: "character", paths: ["call"] }),
  // WB-CRIME (1) — crimewatchService.js Handle_SetSafetyLevel on "crimewatch".
  declare({ service: "crimewatch", method: "SetSafetyLevel", kind: "mutation", scope: "character", paths: ["call"] }),
  // R96 Phase-4 top-level WRITES — corpRegistry batch A (WB-CORPREG split 1 of ~3):
  // bulletins + labels + contacts + titles, 15 writes on the SAME "corpRegistry"
  // service the R80/R81/R82 reads opened. Retail addresses corpRegistry per-corp via
  // eveMoniker.GetCorpRegistry(corpID) -> Moniker("corpRegistry", corpID) ->
  // MachoBindObject, but — exactly like the R80-82 reads and corpRegistry.
  // GetCorporation (R37) — every Handle_* here resolves the corp from the SESSION
  // (resolveCorporationID(session)), never from a bound context, so they ride the
  // ORDINARY top-level /call seam (heldTopLevelCall("corpRegistry", <method>)); NO
  // MachoBindObject two-step. corpRegistry.MachoBindObject is STILL NOT listed — a
  // browser cannot BIND a FOREIGN corp, so these writes act ONLY on the session's
  // own corp; a caller-supplied bulletinID/labelID/titleID/contactID that is not in
  // the session-corp table simply MISSES (no-op), never mutating another corp.
  //
  // ⚠ ROLE-GATED: corpRegistry writes are CEO/director-role-gated server-side; a
  // session lacking the role gets a role refusal / error return — CORRECT server
  // behavior, not a bridge bug. Each is CONFIRM-GATED at the BFF
  // (requireWriteConfirmation). ⚠ EXTRA-CARE destructive (reachable + refused-
  // without-confirm ONLY, NEVER fired live): DeleteBulletin, DeleteLabel,
  // RemoveCorporateContacts. Every Handle_* grep-confirmed to exist in
  // corpRegistryRuntime.js. This flips these writes from refused (through R95) to
  // allowed.
  //
  // Bulletins (4) — corpRegistryRuntime.js Handle_* on "corpRegistry".
  declare({ service: "corpRegistry", method: "AddBulletin", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateBulletin", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateBulletinOrder", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DeleteBulletin", kind: "mutation", scope: "character", paths: ["call"] }),
  // Contact labels (5).
  declare({ service: "corpRegistry", method: "CreateLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "EditLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DeleteLabel", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "AssignLabels", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "RemoveLabels", kind: "mutation", scope: "character", paths: ["call"] }),
  // Corporate contacts (4).
  declare({ service: "corpRegistry", method: "AddCorporateContact", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "EditCorporateContact", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "RemoveCorporateContacts", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "EditContactsRelationshipID", kind: "mutation", scope: "character", paths: ["call"] }),
  // Titles (2).
  declare({ service: "corpRegistry", method: "UpdateTitle", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateTitles", kind: "mutation", scope: "character", paths: ["call"] }),
  // R97 Phase-4 top-level WRITES — corpRegistry batch B (WB-CORPREG split 2 of ~3):
  // member/corp config + settings (14 writes). Same dispatch as batch A — every
  // Handle_* resolves the corp from the SESSION (resolveCorporationID(session)) and
  // rides the ORDINARY top-level /call seam; corpRegistry.MachoBindObject is STILL
  // NOT listed, so a browser cannot bind a FOREIGN corp and every write acts only on
  // the session's own corp (UpdateMember/UpdateMembers scope the member to the
  // session-corp runtime — a member not in this corp simply MISSES). Confirm-gated
  // at the BFF; role-gated server-side (CEO/director) — a role refusal is correct.
  // ⚠ EXTRA-CARE (reachable + refused-without-confirm ONLY, never fired live):
  // DeleteTitle (destructive) and ExecuteActions (a generic corp-action executor
  // that can drive multiple role-gated mutations). Every Handle_* grep-confirmed in
  // corpRegistryRuntime.js. This flips these writes from refused (through R96) to
  // allowed.
  declare({ service: "corpRegistry", method: "UpdateMember", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateMembers", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateCorporation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateCorporationAbilities", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateLogo", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateDivisionNames", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "SetAccountKey", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "SetCorpWelcomeMail", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "SetStructureReinforceDefault", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "RegisterNewAggressionSettings", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "RegisterNewAcceptStructureSettings", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "RegisterNewCorpMailRestrictionSettings", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DeleteTitle", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "ExecuteActions", kind: "mutation", scope: "character", paths: ["call"] }),
  // R98 Phase-4 top-level WRITES — corpRegistry batch C (WB-CORPREG split 3 of 3,
  // CLOSES corpRegistry writes at 43/43): shares / dividend / kicks / applications /
  // alliance / war (14 writes). Same dispatch as batches A/B — every Handle_* rides
  // the ORDINARY top-level /call seam and the DECLARER/ACTOR/SPENDER is derived from
  // the SESSION (resolveCorporationID / resolveCharacterID), NOT a bound context;
  // corpRegistry.MachoBindObject is STILL NOT listed. Confirm-gated at the BFF;
  // role-gated server-side (CEO/director) — a role refusal is correct.
  // ⚠⚠ EVERY ONE is FINANCIAL or DESTRUCTIVE — reachable + refused-without-confirm
  // ONLY, NEVER fired live: PayoutDividend/AddCorporation/CreateAlliance/
  // DeclareWarAgainst (spend ISK), KickOutMember/KickOutMembers/ResignFromCEO
  // (destructive), the share moves and the application/alliance writes.
  // ⚠ ARG-INJECTION (flagged, not fixed here): _MoveShares (MoveCompanyShares/
  // MovePrivateShares) reads args[0] as a caller-supplied corporationID (defaults to
  // the session corp) — the dedicated BFF routes pass null so it resolves to the
  // SESSION corp, but the generic /api/bridge/call seam could still steer a foreign
  // corp's company-share treasury (see docs/arg-injection-leak-handoff.md).
  // Every Handle_* grep-confirmed in corpRegistryRuntime.js.
  declare({ service: "corpRegistry", method: "MoveCompanyShares", kind: "mutation", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 0, field: "corporationID" }) }),
  declare({ service: "corpRegistry", method: "MovePrivateShares", kind: "mutation", scope: "character", paths: ["call"], argumentScope: Object.freeze({ index: 0, field: "corporationID" }) }),
  declare({ service: "corpRegistry", method: "PayoutDividend", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "KickOutMember", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "KickOutMembers", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "ResignFromCEO", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "InsertApplication", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "InsertInvitation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "UpdateApplicationOffer", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "AddCorporation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "CreateAlliance", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "ApplyToJoinAlliance", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DeleteAllianceApplication", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "corpRegistry", method: "DeclareWarAgainst", kind: "mutation", scope: "character", paths: ["call"] }),
  // R99 Phase-4 top-level WRITES — allianceRegistry + warRegistry + corpStationMgr
  // (WB-ALLYREG + WB-WARREG + WB-CORPSTN, 20 writes). Like the R83/R84 allianceRegistry
  // reads and the R79 warRegistry/corpStationMgr reads, each of these services dispatches
  // on the ORDINARY top-level /call seam; the acting ALLIANCE derives from the SESSION
  // (resolveAllianceIDFromSession) and the acting WAR ENTITY / CORP from the SESSION
  // (resolveWarEntityID / resolveCorporationID). NONE of the three MachoBindObject pairs
  // is listed, so a browser cannot bind a FOREIGN alliance/war/corp as the acting party.
  // Confirm-gated at the BFF; allianceRegistry/warRegistry writes are exec-role-gated
  // server-side, while MoveCorpHQHere is Director- and current-station-gated — a role or
  // location refusal is CORRECT.
  // ⚠⚠ FINANCIAL / DESTRUCTIVE / CONSEQUENTIAL (reachable + refused-without-confirm ONLY,
  // NEVER fired live): PayBill (spends ISK), MoveCorpHQHere (changes corporation HQ),
  // DeleteRelationship (destroys), AcceptAllyNegotiation / AcceptSurrender /
  // DeclineSurrender (change war state). The rest are governance writes.
  // ⚠ ARG-INJECTION (flagged, not fixed here — see docs/arg-injection-leak-handoff.md):
  // the warRegistry accept/decline/retract/set verbs and allianceRegistry.UpdateAlliance
  // act on a CALLER-SUPPLIED warNegotiationID / warID / allianceID with no session-party
  // gate. Every Handle_* grep-confirmed in allianceRegistryRuntime.js /
  // warRegistryService.js / corpStationMgrService.js.
  declare({ service: "allianceRegistry", method: "SetRelationship", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "DeleteRelationship", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "AddAllianceContact", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "AddBulletin", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "UpdateApplication", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "PayBill", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "SetPrimeHour", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "SetCapitalSystem", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "DeclareExecutorSupport", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "allianceRegistry", method: "UpdateAlliance", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "CreateWarAllyOffer", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "warRegistry", method: "RetractWarAllyOffer", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "CreateSurrenderNegotiation", kind: "mutation", scope: "character", paths: ["call"] }),
  declare({ service: "warRegistry", method: "AcceptAllyNegotiation", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "DeclineAllyOffer", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "AcceptSurrender", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "DeclineSurrender", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "RetractMutualWar", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "warRegistry", method: "SetOpenForAllies", kind: "mutation", scope: "character", paths: ["call"], blocked: "The audited handler lacks a browser-safe ownership or privilege check." }),
  declare({ service: "corpStationMgr", method: "MoveCorpHQHere", kind: "mutation", scope: "character", paths: ["call"] }),
  // R105 PLUMBING sweep — WB-FLEET: the 16 Phase-4 BOUND fleet composition / membership /
  // broadcast WRITES that hang off the SAME fleetObjectHandler.MachoBindObject bind (R72,
  // allowlisted above). CLOSES WB-FLEET (21/21 across the R95 top-level + these 16 bound)
  // and brings the writes phase to 298/301. Unlike the scanMgr bind, MachoBindObject
  // ACCEPTS a caller fleetID — but the BFF dispatches these off fleetBindSpec() with args:[]
  // (dispatchBoundFleetWrite in server.js), so the server binds the SESSION's OWN fleet
  // (session.fleetid; documented "never leaks"). The dedicated routes NEVER pass a caller
  // fleetID; the caller-fleetID path lives only on the generic /api/bridge/call seam (the
  // #26-#30 bind-gateway leak, flagged separately). Reachable ONLY via confirm-gated BFF
  // POST routes (the browser must send `confirm:true` or the route refuses before any
  // dispatch); DisbandFleet (destroys the whole fleet) and KickMember (removes another
  // char) carry extra-explicit confirm messages. FAST-MODE: none fired live (operator owns
  // EveJS; no server restart) — the handlers return true / null / an ack, carried through.
  //
  // ⚠ ROLE-GATE (checked, NOT flagged): every roster mutator is role-gated server-side by
  // the session char's fleet job/role BEFORE it touches the roster —
  // KickMember/MoveMember/CreateSquad → ensureCommanderOrBoss; DisbandFleet/MakeLeader/
  // CreateWing/SetOptions → ensureFleetBoss (creator); LeaveFleet/SetMotdEx/SendBroadcast/
  // Invite/MassInvite/AcceptInvite/RejectInvite/Reconnect → ensureFleetMembership.
  // UpdateMemberInfo operates on the SESSION char only (args[0] is a shipTypeID, NOT a
  // memberID). A non-boss/non-member cannot kick/disband/promote — throwWrappedUserError
  // ("FleetNotCreator"/"FleetNotCommanderOrBoss"/"FleetNotInFleet") fires first. No
  // privilege-escalation-within-fleet path; no handoff-doc flag added.
  declare({ service: "fleetObjectHandler", method: "CreateWing", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "CreateSquad", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "MoveMember", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "KickMember", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "MakeLeader", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "LeaveFleet", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "DisbandFleet", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "SetOptions", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "SetMotdEx", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "UpdateMemberInfo", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "SendBroadcast", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "Invite", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "MassInvite", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "AcceptInvite", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "RejectInvite", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
  declare({ service: "fleetObjectHandler", method: "Reconnect", kind: "mutation", scope: "character", paths: ["bound"], fleetScope: true }),
]);

module.exports = { WEB_CALL_POLICIES };
