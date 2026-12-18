"""Project the fitted component, fighter, and locator records used by EveJS."""

import copy
import json


SPACE_COMPONENTS = "spacecomponentsbytype.fsdbinary"


def round_floats(value):
    if isinstance(value, float):
        rounded = round(value, 5)
        return 0.0 if rounded == 0 else rounded
    if isinstance(value, dict):
        return {key: round_floats(item) for key, item in value.items()}
    if isinstance(value, list):
        return [round_floats(item) for item in value]
    return value


def whole_number(value):
    """3.0 becomes 3 (the hand-reviewed tables store integral values as integers)."""
    if isinstance(value, float) and value == int(value):
        return int(value)
    if isinstance(value, dict):
        return {key: whole_number(item) for key, item in value.items()}
    if isinstance(value, list):
        return [whole_number(item) for item in value]
    return value


def build_entity_standings(client, shipped):
    rows = [
        {"typeID": type_id,
         "friendlyResponseThreshold": row.get("friendlyResponseThreshold"),
         "hostileResponseThreshold": row.get("hostileResponseThreshold")}
        for type_id, row in sorted(client.component("entityStandings").items())
    ]
    table = copy.deepcopy(shipped)
    table["typeIDs"] = [row["typeID"] for row in rows]
    table["types"] = rows
    table["friendlyThresholds"] = sorted({row["friendlyResponseThreshold"] for row in rows})
    table["hostileThresholds"] = sorted({row["hostileResponseThreshold"] for row in rows})
    table["counts"] = {"uniqueHostileThresholdCount": len(table["hostileThresholds"]),
                       "typeCount": len(rows),
                       "uniqueFriendlyThresholdCount": len(table["friendlyThresholds"])}
    return table


def component_source(client, extra):
    info = client.resource(SPACE_COMPONENTS)
    source = {"authority": "Matching native client resource and loader", "build": client.build,
              "resource": info["resource"], "md5": info["md5"]}
    if "sha256" in info:
        source["sha256"] = info["sha256"]
    source["sourceTypeCount"] = len(client.components)
    source.update(extra)
    return source


def build_tow(client, shipped):
    rows = [{"typeID": type_id, "startTowingMaxRange": row["startTowingMaxRange"],
             "breakTowAboveRange": row["breakTowAboveRange"], "followAtRange": row["followAtRange"],
             "towingShipTypeListID": row["towingShipTypeListID"]}
            for type_id, row in sorted(client.component("towGameObjective").items())]
    scope = shipped["source"]["scope"]
    return {"version": shipped["version"], "source": component_source(client, {"scope": scope}),
            "types": whole_number(rows)}


def build_ship_link(client, shipped):
    rows = []
    for type_id, row in sorted(client.component("linkWithShip").items()):
        rows.append({
            "typeID": type_id,
            "linkableShipTypeListID": row["linkableShipTypeListID"],
            "linkDuration": row["linkDuration"],
            "maxLinkRange": row["maxLinkRange"],
            "omegaOnly": bool(row["omegaOnly"]),
            "characterEnergyCost": row.get("characterEnergyCost"),
            "solarsystemInterferenceCost": row.get("solarsystemInterferenceCost"),
            "dbuffs": {key: row["dbuffs"][key] for key in sorted(row["dbuffs"], key=int)},
            "dbuffPostLinkDuration": row["dbuffPostLinkDuration"],
            "keepDbuffDurationOnLinkBreak": bool(row["keepDbuffDurationOnLinkBreak"]),
            "canRelink": bool(row["canRelink"]),
            "applyPvpFlag": bool(row["applyPvpFlag"]),
            "linkEffectGraphicIDOverride": row["linkEffectGraphicIDOverride"],
        })
    old = shipped["source"]
    source = component_source(client, {
        "clientContract": old["clientContract"].replace("V24.01", "V24.02"),
        "scope": "Three linkWithShip definitions only; no runtime or player rows. generateCynoInhibitor (0 on all three) is not carried."})
    return {"version": shipped["version"], "source": source, "types": whole_number(rows)}


def build_micro_jump(client, shipped):
    rows = [{"typeID": type_id, "interactionRange": row["interactionRange"], "maxShipMass": row["maxShipMass"],
             "spoolUpDurationMillisec": row["spoolUpDurationMillisec"]}
            for type_id, row in sorted(client.component("microJumpDriver").items())]
    old = shipped["source"]
    source = component_source(client, {
        "clientContract": old["clientContract"].replace("V24.01", "V24.02"),
        "scope": "Two installed published mobile types; the values are the client's microJumpDriver rows and match the values the server already used."})
    return {"version": shipped["version"], "source": source, "types": whole_number(rows)}


def build_fighter_abilities(client, shipped):
    raw = client.raw("fighterabilitiesbytype.static.json")
    types = []
    for key in sorted(raw, key=int):
        slots = []
        for slot in range(3):
            ability = raw[key].get("abilitySlot%d" % slot)
            if ability is None:
                continue
            charges = ability.get("charges")
            slots.append({"slotID": slot, "abilityID": ability["abilityID"],
                          "cooldownSeconds": ability.get("cooldownSeconds"),
                          "charges": ({"chargeCount": charges["chargeCount"],
                                       "rearmTimeSeconds": charges["rearmTimeSeconds"]} if charges else None)})
        types.append({"typeID": int(key), "abilitySlots": slots})
    table = copy.deepcopy(shipped)
    table["types"] = types
    table["fighterTypesByID"] = {str(row["typeID"]): row for row in types}
    table["counts"] = {"abilityCount": len(table["abilities"]), "fighterTypeCount": len(types)}
    return table


def read_jsonl(path):
    with path.open(encoding="utf-8-sig") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def sde_source(client, sde_dir):
    [metadata] = read_jsonl(sde_dir / "_sde.jsonl")
    sde_build = getattr(client, "sde_build", client.build)
    if metadata["buildNumber"] != sde_build:
        raise ValueError(f"The public SDE does not match build {sde_build}")
    return {key: metadata[key] for key in ("buildNumber", "releaseDate")}


def build_fighters_from_bindings(client, sde_dir, bindings, authority_source):
    native = client.raw("fighterabilities.static.json")
    if set(native) != set(bindings):
        raise ValueError("Fighter ability definitions and effect bindings name different abilities")
    effects = {row["name"]: row for row in read_jsonl(sde_dir / "dogmaEffects.jsonl")}
    ability_authority = {}
    abilities = []
    for key, raw in sorted(native.items(), key=lambda pair: int(pair[0])):
        const = bindings[key]
        # The installed projection resolves the symbolic effect name against the SDE.
        name = const.removeprefix("effect")
        family = name[0].lower() + name[1:]
        effect = effects.get(family, {})
        ability_authority[key] = {"abilityID": int(key), "effectConstName": const, "effectFamily": family}
        abilities.append({
            "abilityID": int(key),
            **{field: raw.get(field) for field in ("displayNameID", "tooltipTextID", "targetMode",
                                                   "iconID", "turretGraphicID")},
            "disallowInHighSec": bool(raw.get("disallowInHighSec")),
            "disallowInLowSec": bool(raw.get("disallowInLowSec")),
            "effectFamily": family,
            "dogmaEffectID": effect.get("_key"),
            "dogmaEffectName": effect.get("name"),
            "dogmaEffectGuid": effect.get("guid"),
            **{field: effect.get(field) for field in ("durationAttributeID", "rangeAttributeID",
                                                      "falloffAttributeID", "trackingSpeedAttributeID")},
            "published": bool(effect.get("published")),
            "isOffensive": bool(effect.get("isOffensive")),
        })
    source = {
        "provider": "EVE Client Static Cache",
        "clientBuild": client.build,
        "clientFiles": {resource: client.resource(resource) for resource in
                        ("fighterabilities.static", "fighterabilitiesbytype.static")},
        "fighterAuthority": authority_source,
        "sdeAuthority": f"eve-online-static-data-{getattr(client, 'sde_build', client.build)}-jsonl",
        "sde": sde_source(client, sde_dir),
    }
    table = build_fighter_abilities(client, {
        "source": source, "counts": {}, "abilities": abilities,
        "types": [], "abilitiesByID": {str(row["abilityID"]): row for row in abilities},
        "fighterTypesByID": {},
    })
    if any(str(slot["abilityID"]) not in bindings for row in table["types"] for slot in row["abilitySlots"]):
        raise ValueError("A fighter slot references an unknown ability")
    return table, {"source": authority_source, "counts": {"abilityCount": len(abilities)},
                   "abilitiesByID": ability_authority}


def build_evermarks_catalog(client, sde_dir):
    resource = "shipcosmeticlicenses.fsdbinary"
    metadata = sde_source(client, sde_dir)
    types = {row["_key"]: row for row in read_jsonl(sde_dir / "types.jsonl")}
    licenses = {}
    for row in client.raw(resource + ".json").values():
        type_id = row["shipCosmeticLicenseTypeID"]
        item = types[type_id]
        if type_id in licenses or row["shipTypeID"] not in types:
            raise ValueError(f"Invalid cosmetic license {type_id}")
        # Entitlements persist the item type as the license ID.
        licenses[type_id] = {"licenseID": type_id, "fsdTypeID": type_id,
                             **{key: row[key] for key in ("shipTypeID", "cosmeticType", "slotGroup")},
                             "name": item["name"]["en"], "published": item["published"]}

    meta = {
        "version": 1,
        "description": "Client cosmetic licenses with empty local offer defaults",
        "clientBuild": client.build,
        "licenseResource": client.resource(resource),
        "sdeAuthority": f"eve-online-static-data-{getattr(client, 'sde_build', client.build)}-jsonl",
        "sdeBuildNumber": metadata["buildNumber"],
        "sdeReleaseDate": metadata["releaseDate"],
    }
    return {"meta": meta, "licensesByTypeID": {str(key): licenses[key] for key in sorted(licenses)},
            "offersByOfferID": {}, "offerIDsByTypeID": {}}


def build_randomized(client, table):
    raw = client.raw("typematerials.fsdbinary.json")
    types = []
    for key in sorted(raw, key=int):
        entries = raw[key].get("randomizedMaterials") or []
        if not entries:
            continue
        rows = [{"quantityMax": e["quantityMax"], "materialTypeID": e["materialTypeID"],
                 "relativeProbability": e.get("relativeProbability"), "quantityMin": e["quantityMin"]} for e in entries]
        types.append({"typeID": int(key), "hasRelativeProbability": any(r["relativeProbability"] is not None for r in rows),
                      "randomizedMaterials": rows})
    table["types"] = types
    table["counts"] = {
        "randomizedTypeCount": len(types),
        "relativeProbabilityTypeCount": sum(row["hasRelativeProbability"] for row in types),
        "randomizedEntryCount": sum(len(row["randomizedMaterials"]) for row in types),
        "relativeProbabilityEntryCount": sum(
            entry["relativeProbability"] is not None for row in types for entry in row["randomizedMaterials"]),
    }
    return table


def build_asteroids(client, table):
    systems = client.raw("asteroidtypesbysolarsystemid.pickle.json")
    table["systems"] = systems
    table["counts"] = {"systemCount": len(systems),
                       "distinctTypeCount": len({ore for ores in systems.values() for ore in ores}),
                       "totalAssignmentCount": sum(map(len, systems.values()))}
    return table


def build_pvp(client, table):
    for resource, rows, id_key in (
        ("pvpfilamentmatchtypes", "matchTypes", "matchTypeID"),
        ("pvpfilamenteventdates", "eventSchedules", "scheduleID"),
    ):
        raw = client.raw(resource + ".fsdbinary.json")
        table[rows] = [{id_key: int(key), **raw[key]} for key in sorted(raw, key=int)]
    return table


def build_graphic_locators(client, table):
    raw = client.raw("graphiclocations.fsdbinary.json")
    for row in table["locators"]:
        locator = raw.get(str(row["graphicLocationID"]), {})
        native = [
            {**entry, **{field: dict(zip("xyz", entry[field])) if isinstance(entry[field], list)
                         else {axis: entry[field][axis] for axis in "xyz"}
                         for field in ("position", "direction")}}
            for entry in locator.get("directionalLocators", [])
        ]
        categories = sorted({entry["category"] for entry in native})
        undock_categories = [category for category in categories if category.startswith("undockPoint")]
        row.update(directionalLocators=native,
                   hasDirectionalLocators=bool(native), directionalLocatorCategories=categories,
                   hasUndockLocators=bool(undock_categories), undockLocatorCategories=undock_categories)
    return table
