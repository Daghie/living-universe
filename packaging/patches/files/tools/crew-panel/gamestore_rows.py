"""Row encoding for gameStore's SQLite backend.

Each logical table is one SQL table shaped ``(key TEXT PRIMARY KEY, json TEXT)``.
Tables listed in ``ROW_GROUPS`` in ``server/src/gameStore/sqliteStore.js`` are
exploded one row per entity, with the row key being the group name, a U+001F
separator, and the entity key. Every other top-level key is stored whole.

Only the encoding this panel needs is reproduced here -- the hireling table and
the Living Universe population table. Everything else in the game store is out
of scope.
"""

ROW_KEY_SEP = "\u001f"

CONTRACTS_TABLE = "industrialHirelingContracts"

# Mirrors ROW_GROUPS[CONTRACTS_TABLE] in sqliteStore.js. If that list ever
# changes upstream, this is the one place the panel needs updating.
CONTRACTS_ROW_GROUPS = ("contracts", "archive")

# The Living Universe population. livingUniverseState.js writes it as V2_PATHS:
# three grouped collections plus three whole-row documents.
NPC_TABLE = "npcRuntimeState"

ACTORS_GROUP = "livingUniverseActorsV2"
FLIGHTS_GROUP = "livingUniverseFlightsV2"
ENCOUNTERS_GROUP = "livingUniverseEncountersV2"

# Mirrors ROW_GROUPS[NPC_TABLE] in sqliteStore.js.
NPC_ROW_GROUPS = (ACTORS_GROUP, FLIGHTS_GROUP, ENCOUNTERS_GROUP)

# Ungrouped rows in the same table. The manifest is written last and only
# reaches status "complete" once every collection row is in place, so it is the
# row that says whether the snapshot can be trusted and how old it is.
MANIFEST_KEY = "livingUniverseStorageV2"
META_KEY = "livingUniverseMetaV2"
ROAMING_KEY = "livingUniverseRoamingV2"


def group_row_prefix(group):
    """The row-key prefix that selects every entity in ``group``."""
    return group + ROW_KEY_SEP


def split_row_key(row_key):
    """Split a stored row key into ``(group, entity_key)``.

    Returns ``(row_key, None)`` for an ungrouped row or a group skeleton.
    """
    separator_index = row_key.find(ROW_KEY_SEP)
    if separator_index < 0:
        return row_key, None
    return row_key[:separator_index], row_key[separator_index + 1:]


def explode_to_rows(table_object, row_groups):
    """Flatten a nested table object into the ``{row_key: value}`` row map.

    The inverse of ``assembleFromRows`` in sqliteStore.js. A group that is
    present but empty still emits its skeleton row, so it round-trips.
    """
    rows = {}
    groups = set(row_groups or ())
    for key, value in (table_object or {}).items():
        is_group = key in groups and isinstance(value, dict)
        if not is_group:
            rows[key] = value
            continue
        rows[key] = {}
        for entity_key, entity in value.items():
            if ROW_KEY_SEP in str(entity_key):
                raise ValueError(
                    "entity key contains reserved separator: "
                    "{}.{}".format(key, entity_key)
                )
            rows[key + ROW_KEY_SEP + str(entity_key)] = entity
    return rows
