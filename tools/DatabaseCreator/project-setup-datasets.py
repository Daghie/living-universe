"""Project the setup export into the same tables as maintainer regeneration."""

import argparse
import json
from pathlib import Path
import client_component_tables as generators
STEMS = {
    f"{name}{extension}.json": name
    for extension, names in [
        (".fsdbinary", ("typematerials", "pvpfilamentmatchtypes", "pvpfilamenteventdates",
                        "shipcosmeticlicenses", "graphiclocations")),
        (".static", ("fighterabilities", "fighterabilitiesbytype")),
        (".pickle", ("asteroidtypesbysolarsystemid",)),
    ] for name in names
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


class Export:
    # build is the stock client the records come from; sde_build the public SDE (they can differ).
    def __init__(self, folder, build, sde_build=None):
        self.folder = folder
        self.build = build
        self.sde_build = build if sde_build is None else sde_build
        self.resources = read_json(folder / "resources.json")
        self.components = self.read("spacecomponentsbytype")

    def read(self, stem):
        rows = {}
        for row in generators.read_jsonl(self.folder / (stem + ".jsonl")):
            key = str(row.pop("_key"))
            if key in rows:
                raise ValueError(f"Duplicate {stem} key: {key}")
            rows[key] = row["value"] if stem == "asteroidtypesbysolarsystemid" else row
        return rows

    def raw(self, resource_file):
        return self.read(STEMS[resource_file])

    def resource(self, resource):
        return self.resources[resource.split(".")[0]]

    def component(self, name):
        return {int(key): row[name] for key, row in self.components.items() if name in row}



def build_alpha_caps(client):
    grades = client.read("clonegrades")
    caps_by_race = {}
    for race, grade in grades.items():
        caps = {}
        for row in grade["skills"]:
            type_id, level = row["typeID"], row["level"]
            if type(type_id) is not int or type_id <= 0 or type(level) is not int or not 1 <= level <= 5:
                raise ValueError(f"Invalid Alpha skill cap in race {race}: {row}")
            if str(type_id) in caps:
                raise ValueError(f"Repeated Alpha skill cap {type_id} in race {race}")
            caps[str(type_id)] = level
        if not caps:
            raise ValueError(f"Empty Alpha skill caps for race {race}")
        caps_by_race[race] = caps
    if not caps_by_race:
        raise ValueError("Missing Alpha clone grades")
    caps = next(iter(caps_by_race.values()))
    if any(row != caps for row in caps_by_race.values()):
        raise ValueError("Race-specific Alpha caps require a race-aware training table")
    return {"source": {"authority": "Matching client clonegrades.static", "build": client.build,
                       **client.resource("clonegrades"), "raceIDs": sorted(map(int, grades))},
            "capsByTypeID": caps}


def build_locator_tables(client, sde_dir):
    types = {row["_key"]: row for row in generators.read_jsonl(sde_dir / "types.jsonl")}
    groups = {row["_key"]: row for row in generators.read_jsonl(sde_dir / "groups.jsonl")}
    graphics = client.read("graphicids")
    station_types = {row["typeID"] for row in generators.read_jsonl(sde_dir / "npcStations.jsonl")}
    # The published Upwell structures and Orbital Skyhooks use this geometry.
    structure_types = {type_id for type_id, row in types.items() if row.get("published") and
                       (groups[row["groupID"]]["categoryID"] == 65 or row["groupID"] == 4736)}
    tables = {}
    for table_name, selected, type_key, name_key in [
        ("stationGraphicLocators", station_types, "stationTypeID", "typeName"),
        ("structureGraphicLocators", structure_types, "typeID", "name"),
    ]:
        locators = []
        for type_id in sorted(selected):
            row = types[type_id]
            graphic_id = row.get("graphicID")
            if not graphic_id:
                raise ValueError(f"Missing graphic ID for {table_name} type {type_id}")
            graphic = graphics[str(graphic_id)]
            locator = {type_key: type_id, name_key: row["name"]["en"], "graphicID": graphic_id,
                       "graphicLocationID": graphic.get("graphicLocationID"),
                       "graphicFile": graphic.get("graphicFile")}
            if table_name == "structureGraphicLocators":
                locator["groupID"] = row["groupID"]
            locators.append(locator)
        tables[table_name] = generators.build_graphic_locators(client, {"locators": locators})
        tables[table_name]["_meta"] = {
            "authority": "Matching client graphics and locators with CCP type identities", "build": client.build,
            "resources": [client.resource("graphicids"), client.resource("graphiclocations")],
            "sdeFiles": ["types.jsonl", "groups.jsonl", "npcStations.jsonl"],
        }
    return tables


def build_direct_projections(client):
    def select(row, fields):
        return {name: row[name] for name in fields}

    academy = client.read("academyship")
    fittings = client.read("fittings")
    offers = []
    for key in sorted(academy, key=int):
        fitting = fittings[key]
        offers.append({
            "fittingID": int(key),
            **select(academy[key], ("categoryID", "descriptionID", "name", "taglineID")),
            **select(fitting, ("shipTypeID", "internalName", "nameID")),
            "shouldOnlineModules": bool(fitting["shouldOnlineModules"]),
            **{name: [select(entry, ("typeID", "amount")) for entry in fitting[name]]
               for name in ("modules", "cargo")},
        })

    bridges = []
    for type_id, bridge in sorted(client.component("structureJumpBridge").items()):
        if bridge is not None:
            bridges.append({
                "typeID": type_id,
                "restrictionTypeList": bridge["restrictionTypeList"],
                **{field: round(bridge[field], 5) for field in
                   (f"zone{zone}Modifier" for zone in range(1, 6))},
            })

    restrictions = {
        owner: {service: round(standing, 5) for service, standing in row["services"].items()}
        for owner, row in client.read("stationstandingsrestrictions").items() if row.get("services")
    }
    if not offers or not bridges or not restrictions:
        raise ValueError("The client produced an empty static table projection")
    source = {"authority": "Matching native client resource and loader", "build": client.build}
    return {
        "academyShipAuthority": {"version": 1, "source": {
            **source, "resources": [client.resource("academyship"), client.resource("fittings")],
            "sourceFittingCount": len(fittings),
        }, "offers": offers},
        "clientJumpBridgeComponents": {"version": 1, "source": {
            **source, **client.resource("spacecomponentsbytype"), "sourceTypeCount": len(client.components),
        }, "types": bridges},
        "stationStandingsRestrictions": {"version": 1, "source": {
            **source, **client.resource("stationstandingsrestrictions"),
        }, "counts": {"ownerCount": len(restrictions), "ruleCount": sum(map(len, restrictions.values()))},
            "restrictionsByOwnerID": restrictions},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", required=True, type=Path)
    parser.add_argument("--build", required=True, type=int)
    parser.add_argument("--sde-build", type=int, help="public SDE build (default: --build)")
    parser.add_argument("--sde", required=True, type=Path)
    parser.add_argument("--seeds", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    client = Export(args.export, args.build, args.sde_build)
    source = {"authority": "Matching client static resource", "build": client.build}
    tables = build_direct_projections(client)
    def seed(name):
        return read_json(args.seeds / (name + ".json"))
    for name, builder in [
        ("clientEntityStandings", generators.build_entity_standings),
        ("clientTowComponents", generators.build_tow),
        ("clientShipLinkComponents", generators.build_ship_link),
        ("clientMicroJumpComponents", generators.build_micro_jump),
        ("asteroidTypesBySolarSystemID", generators.build_asteroids),
        ("clientPvpFilaments", generators.build_pvp),
        ("reprocessingClientRandomizedMaterials", generators.build_randomized),
    ]:
        tables[name] = builder(client, {"version": 1, "source": {**source, "scope": "", "clientContract": ""}})
        if name in ("asteroidTypesBySolarSystemID", "clientEntityStandings", "reprocessingClientRandomizedMaterials"):
            del tables[name]["version"]
        if name == "clientEntityStandings":
            del tables[name]["source"]
            tables[name]["_meta"] = {"clientBuild": client.build, "resource": client.resource("spacecomponentsbytype")["md5"]}
        if name == "reprocessingClientRandomizedMaterials":
            del tables[name]["source"]
            tables[name]["_meta"] = {"source": "client typematerials.fsdbinary",
                                     "verifiedClientBuild": client.build,
                                     "verifiedResources": [client.resource("typematerials")]}
    tables["skillTrainingAlphaCaps"] = build_alpha_caps(client)
    tables.update(build_locator_tables(client, args.sde))
    tables["evermarksCatalog"] = generators.build_evermarks_catalog(client, args.sde)
    bindings = read_json(args.export / "fighter-bindings.json")
    tables["fighterAbilities"], _bindings = generators.build_fighters_from_bindings(
        client, args.sde, bindings, {"clientBuild": client.build, "codeSha256":
                                    (args.export / "code.sha256").read_text(encoding="utf-8")})
    args.output.write_text(json.dumps(tables, allow_nan=False), encoding="utf-8")


if __name__ == "__main__":
    main()
