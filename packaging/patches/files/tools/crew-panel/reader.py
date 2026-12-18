"""Read industrial hireling contracts out of a game store, read-only.

This module never writes. The SQLite connection is opened with ``mode=ro`` in
the URI, so read-only is enforced by SQLite's pager rather than by convention,
and WAL mode means a running server is neither blocked by nor blocks this read.

Freshness: gameStore flushes on a 2 second debounce
(server/src/gameStore/index.js) and the hireling scheduler ticks every
``industrialHirelingsSchedulerIntervalMs`` (5 s by default), so a read here is
at worst a couple of seconds behind state that only moves every five.

The public entry point is :func:`read_panel`.
"""

import json
import os
import sqlite3
import time

from gamestore_rows import (
    CONTRACTS_TABLE,
    group_row_prefix,
    split_row_key,
)
from names import NameBook
# open_readonly is re-exported deliberately: it was this module's API before
# store.py existed, and test_reader still reaches for reader.open_readonly.
from store import open_readonly, table_exists

HOUR_MS = 60 * 60 * 1000

# From industrialHirelingContracts.js: CONTRACT_STATE / ORDER.
ACTIVE_STATES = ("active", "paused")

ORDER_LABELS = {
    "standby": "Standby",
    "support_mining": "Mining",
    "haul_operation": "Hauling",
    "return_home": "Returning home",
    "emergency_withdraw": "Withdrawing",
}

STATE_LABELS = {
    "active": "Active",
    "paused": "Paused",
    "dismissed": "Dismissed",
    "expired": "Expired",
    "lost": "Lost",
}


def _as_int(value, fallback=0):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return fallback
    return number


def _as_float(value, fallback=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return fallback


def load_contract_rows(connection):
    """Return ``([(contract_id, record)], errors)`` for every stored contract.

    Relies on the grouped-row layout: one row per contract, keyed
    ``contracts<U+001F><contractID>``. The bare ``contracts`` skeleton row is
    skipped. A row whose JSON will not parse is reported rather than raised, so
    one bad record cannot blank the panel. The prefix contains no LIKE
    wildcards, so it needs no escaping.
    """
    prefix = group_row_prefix("contracts")
    cursor = connection.execute(
        'SELECT key, json FROM "{}" WHERE key LIKE ?'.format(CONTRACTS_TABLE),
        (prefix + "%",),
    )
    records = []
    errors = []
    for row in cursor:
        _, entity_key = split_row_key(row["key"])
        if not entity_key:
            continue
        try:
            record = json.loads(row["json"])
        except ValueError as error:
            errors.append({"contractID": entity_key, "error": str(error)})
            continue
        if isinstance(record, dict):
            records.append((entity_key, record))
        else:
            errors.append(
                {"contractID": entity_key, "error": "record is not an object"}
            )
    return records, errors


def _normalize_navigation(navigation, now_ms, book):
    if not isinstance(navigation, dict):
        return None
    phase = str(navigation.get("phase") or "")
    arrival_at_ms = _as_int(navigation.get("arrivalAtMs"))
    route = [_as_int(system_id) for system_id in (navigation.get("routeSystemIDs") or [])]
    leg_index = _as_int(navigation.get("legIndex"))
    return {
        "phase": phase,
        "docked": phase == "docked",
        "inTransit": phase not in ("", "docked"),
        "legIndex": leg_index,
        "legCount": max(0, len(route) - 1),
        "arrivalAtMs": arrival_at_ms,
        "arrivalInMs": (arrival_at_ms - now_ms) if arrival_at_ms else None,
        "destinationSystem": book.system(navigation.get("destinationSystemID")),
        "destinationStation": book.station(navigation.get("destinationStationID")),
    }


def _normalize_crew(record):
    """Roster summary. Legacy schemaVersion 1 records have no members[].

    ``lost`` counts members the runtime has marked ``state: "lost"``.
    ``hullLosses`` is the contract's own lifetime counter, which is what
    recordHullLoss() increments -- it does not mark a member, so the two
    numbers move independently and both are worth showing.
    """
    hull_losses = _as_int((record.get("statistics") or {}).get("hullLosses"))
    members = record.get("members")
    if not isinstance(members, list) or not members:
        # A legacy contract is a single pilot in a single hull.
        ship_type_id = _as_int(record.get("shipTypeID"))
        return {
            "isCrew": False,
            "total": 1 if ship_type_id else 0,
            "alive": 1 if ship_type_id else 0,
            "lost": 0,
            "hullLosses": hull_losses,
            "members": [],
        }

    normalized = []
    lost = 0
    for member in members:
        if not isinstance(member, dict):
            continue
        state = str(member.get("state") or "")
        if state == "lost":
            lost += 1
        normalized.append({
            "slotID": member.get("slotID"),
            "role": member.get("role"),
            "shipTypeName": member.get("shipTypeName"),
            "shipName": member.get("shipName"),
            "pilotName": member.get("pilotName"),
            "isCrewChief": member.get("isCrewChief") is True,
            "state": state,
            "materialized": state not in ("unmaterialized", "lost", ""),
            "statistics": member.get("statistics") or {},
        })
    return {
        "isCrew": True,
        "total": len(normalized),
        "alive": len(normalized) - lost,
        "lost": lost,
        "hullLosses": hull_losses,
        "members": normalized,
    }


def _normalize_cargo(record):
    """Cargo summary. ``cargoState`` exists only on crew contracts."""
    cargo_state = record.get("cargoState")
    summary = {
        "status": record.get("cargoStatus"),
        "policy": record.get("cargoPolicy"),
        "activeManifestID": record.get("activeManifestID"),
        "minerHoldM3": 0.0,
        "sealedCanCount": 0,
        "sealedCanM3": 0.0,
        "haulerLoadM3": 0.0,
        "activeTrip": None,
        "hasDetail": isinstance(cargo_state, dict),
    }
    if not isinstance(cargo_state, dict):
        return summary

    def total_volume(container):
        if not isinstance(container, dict):
            return 0.0
        running = 0.0
        for entry in container.values():
            if isinstance(entry, dict):
                running += _as_float(entry.get("volumeM3") or entry.get("m3"))
        return running

    summary["minerHoldM3"] = total_volume(cargo_state.get("minerHolds"))
    summary["haulerLoadM3"] = total_volume(cargo_state.get("haulerLoads"))

    sealed = cargo_state.get("sealedCans")
    if isinstance(sealed, list):
        summary["sealedCanCount"] = len(sealed)
        summary["sealedCanM3"] = sum(
            _as_float(can.get("volumeM3") or can.get("m3"))
            for can in sealed
            if isinstance(can, dict)
        )

    trip = cargo_state.get("activeTrip")
    summary["activeTrip"] = trip if isinstance(trip, dict) else None
    return summary


def _normalize_money(record, now_ms):
    """Quoted contract pricing.

    None of these figures are charged. `mobilizationFeeISK`,
    `refundableLossEscrowISK`, `activePayrollISKPerHour` and
    `contractBalanceISK` are copied from industrialMiningCrewCatalog.js onto
    the record at hire and are read by nothing else in the server -- there is
    no wallet call anywhere in services/industrialHirelings/. `notionalAccrued`
    is this panel's own arithmetic, not a debt the game is tracking.
    """
    payroll_per_hour = _as_float(record.get("activePayrollISKPerHour"))
    created_at_ms = _as_int(record.get("createdAtMs"))
    expires_at_ms = _as_int(record.get("expiresAtMs"))
    billed_until_ms = min(now_ms, expires_at_ms) if expires_at_ms else now_ms
    elapsed_ms = max(0, billed_until_ms - created_at_ms) if created_at_ms else 0

    return {
        "payrollPerHour": payroll_per_hour,
        "mobilizationFee": _as_float(record.get("mobilizationFeeISK")),
        "lossEscrow": _as_float(record.get("refundableLossEscrowISK")),
        "balance": _as_float(record.get("contractBalanceISK")),
        "notionalAccrued": payroll_per_hour * (elapsed_ms / HOUR_MS),
        "elapsedMs": elapsed_ms,
        "charged": False,
    }


def normalize_contract(contract_id, record, now_ms, book):
    """Turn a stored record into the flat shape the panel renders."""
    state = str(record.get("state") or "")
    order = str(record.get("order") or "")
    expires_at_ms = _as_int(record.get("expiresAtMs"))
    paid_through_at_ms = _as_int(record.get("paidThroughAtMs"))
    current_system_id = _as_int(record.get("currentSystemID"))
    assigned_system_id = _as_int(record.get("assignedSystemID"))

    return {
        "contractID": contract_id,
        "serial": _as_int(record.get("serial")),
        "schemaVersion": _as_int(record.get("schemaVersion"), 1),
        "isCrewContract": _as_int(record.get("schemaVersion"), 1) >= 2,
        "crewName": record.get("crewName") or None,
        "crewTypeID": record.get("crewTypeID"),
        "tier": record.get("tier"),
        "tierLabel": record.get("tierLabel"),
        "packageName": record.get("packageName"),
        "composition": record.get("composition"),
        "role": record.get("role"),
        "state": state,
        "stateLabel": STATE_LABELS.get(state, state or "unknown"),
        "isActive": state in ACTIVE_STATES,
        "order": order,
        "orderLabel": ORDER_LABELS.get(order, order or "unknown"),
        "threatState": record.get("threatState"),
        "owner": {
            "characterID": _as_int(record.get("ownerCharacterID")),
            "corporationID": _as_int(record.get("ownerCorporationID")),
            "allianceID": _as_int(record.get("ownerAllianceID")),
        },
        "location": {
            "currentSystem": book.system(current_system_id),
            "assignedSystem": book.system(assigned_system_id),
            "homeStation": book.station(record.get("homeStationID")),
            "destinationStation": book.station(record.get("destinationStationID")),
            "navigation": _normalize_navigation(record.get("navigation"), now_ms, book),
        },
        "crew": _normalize_crew(record),
        "cargo": _normalize_cargo(record),
        "money": _normalize_money(record, now_ms),
        "time": {
            "createdAtMs": _as_int(record.get("createdAtMs")),
            "updatedAtMs": _as_int(record.get("updatedAtMs")),
            "expiresAtMs": expires_at_ms,
            "expiresInMs": (expires_at_ms - now_ms) if expires_at_ms else None,
            "paidThroughAtMs": paid_through_at_ms,
        },
        "statistics": record.get("statistics") or {},
    }


def summarize(contracts):
    """Fleet-level totals across the active contracts only."""
    active = [contract for contract in contracts if contract["isActive"]]
    working = [
        contract for contract in active
        if contract["order"] in ("support_mining", "haul_operation")
    ]
    expiries = [
        contract["time"]["expiresAtMs"]
        for contract in active
        if contract["time"]["expiresAtMs"]
    ]
    return {
        "contractCount": len(contracts),
        "activeCount": len(active),
        "workingCount": len(working),
        "crewCount": sum(contract["crew"]["total"] for contract in active),
        "lostCount": sum(contract["crew"]["lost"] for contract in active),
        "hullLosses": sum(contract["crew"]["hullLosses"] for contract in contracts),
        "payrollPerHour": sum(contract["money"]["payrollPerHour"] for contract in active),
        "notionalAccrued": sum(contract["money"]["notionalAccrued"] for contract in active),
        "mobilizationFee": sum(contract["money"]["mobilizationFee"] for contract in active),
        "lossEscrow": sum(contract["money"]["lossEscrow"] for contract in active),
        "soonestExpiryAtMs": min(expiries) if expiries else None,
        "oreMinedM3": sum(
            _as_float(contract["statistics"].get("oreMinedM3")) for contract in contracts
        ),
        "cargoHauledM3": sum(
            _as_float(contract["statistics"].get("cargoHauledM3")) for contract in contracts
        ),
    }


def read_panel(db_path, book=None, now_ms=None):
    """Read every contract and summarize. Never raises on missing data.

    Returns a dict with ``available``, ``message``, ``contracts``, ``totals``
    and ``errors``. ``available`` is False when the database or the hireling
    table is not there -- a stock EveJS tree, or Living Universe switched off.
    """
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    book = book or NameBook.load()
    envelope = {
        "nowMs": now_ms,
        "dbPath": db_path,
        "available": False,
        "message": None,
        "namesLoaded": book.loaded,
        "contracts": [],
        "totals": summarize([]),
        "errors": [],
    }

    if not os.path.isfile(db_path):
        envelope["message"] = "No game store at {}".format(db_path)
        return envelope

    try:
        connection = open_readonly(db_path)
    except sqlite3.Error as error:
        envelope["message"] = "Could not open the game store read-only: {}".format(error)
        return envelope

    try:
        if not table_exists(connection, CONTRACTS_TABLE):
            envelope["message"] = (
                "This game store has no {} table. Either Living Universe is not "
                "installed in this tree, or industrialHirelingsEnabled is off."
            ).format(CONTRACTS_TABLE)
            return envelope

        records, errors = load_contract_rows(connection)
        contracts = []
        for contract_id, record in records:
            try:
                contracts.append(normalize_contract(contract_id, record, now_ms, book))
            except Exception as error:  # one bad record must not blank the panel
                errors.append({"contractID": contract_id, "error": repr(error)})

        contracts.sort(key=lambda contract: (not contract["isActive"], contract["serial"]))
        envelope["available"] = True
        envelope["contracts"] = contracts
        envelope["totals"] = summarize(contracts)
        envelope["errors"] = errors
        if not contracts:
            envelope["message"] = (
                "No hireling contracts yet. Dock in game and run "
                "/hireling hire crew <crewTypeID>."
            )
        return envelope
    except sqlite3.Error as error:
        envelope["message"] = "Read failed: {}".format(error)
        return envelope
    finally:
        connection.close()
