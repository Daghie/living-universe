"""Build a throwaway game store: hireling contracts and an ambient population.

Runs ``fixture_contracts.js`` under Node to produce contract records from
Living Universe's own contract service, takes a hand-built population from
``fixture_population.py``, and writes both into a scratch SQLite file using the
same ``(key, json)`` schema and row-key encoding the real game store uses.
Nothing here touches a real database.

The two halves are sourced differently on purpose, and
``fixture_population.py`` explains why the population cannot be generated the
way the contracts are.

    python fixture.py                      # writes .\\fixture-gamestore.sqlite
    python fixture.py --out path\\to.sqlite
    python fixture.py --no-node            # population only, no Node needed
"""

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

import fixture_population
from gamestore_rows import (
    CONTRACTS_ROW_GROUPS,
    CONTRACTS_TABLE,
    NPC_ROW_GROUPS,
    NPC_TABLE,
    explode_to_rows,
)

HERE = os.path.dirname(os.path.abspath(__file__))
GENERATOR = os.path.join(HERE, "fixture_contracts.js")
DEFAULT_OUTPUT = os.path.join(HERE, "fixture-gamestore.sqlite")

# Not a game store key. Lets a test read the fixture as of the moment it was
# built, instead of failing on the file's age.
BUILT_AT_KEY = "__fixtureBuiltAt"


def generate_table_object(node_executable="node"):
    """Run the Node generator and return the table object it produced."""
    if not os.path.isfile(GENERATOR):
        raise SystemExit("generator not found: {}".format(GENERATOR))
    if shutil.which(node_executable) is None:
        raise SystemExit(
            "'{}' is not on PATH. The fixture needs Node to run Living "
            "Universe's own contract service.".format(node_executable)
        )

    handle, temporary_path = tempfile.mkstemp(suffix=".json", prefix="hireling-fixture-")
    os.close(handle)
    try:
        completed = subprocess.run(
            [node_executable, GENERATOR, temporary_path],
            cwd=HERE,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            sys.stderr.write(completed.stderr)
            raise SystemExit(
                "fixture_contracts.js exited {}".format(completed.returncode)
            )
        # The generator reports each scenario, and any transition it could not
        # reach, on stderr. Pass that through so a thin fixture is visible.
        for line in completed.stderr.splitlines():
            if line.startswith("*") or line.strip().startswith("- skipped"):
                print(line)
        with open(temporary_path, encoding="utf-8") as stream:
            return json.load(stream)
    finally:
        os.unlink(temporary_path)


def write_gamestore(tables, output_path):
    """Write ``{table_name: (table_object, row_groups)}`` into a fresh SQLite file."""
    if os.path.exists(output_path):
        os.unlink(output_path)
    for suffix in ("-wal", "-shm"):
        stale = output_path + suffix
        if os.path.exists(stale):
            os.unlink(stale)

    written = 0
    connection = sqlite3.connect(output_path)
    try:
        for table_name, (table_object, row_groups) in tables.items():
            rows = explode_to_rows(table_object, row_groups)
            connection.execute(
                'CREATE TABLE IF NOT EXISTS "{}" '
                "(key TEXT PRIMARY KEY, json TEXT NOT NULL)".format(table_name)
            )
            connection.executemany(
                'INSERT OR REPLACE INTO "{}" (key, json) VALUES (?, ?)'.format(
                    table_name
                ),
                [
                    (key, json.dumps(value, separators=(",", ":")))
                    for key, value in rows.items()
                ],
            )
            written += len(rows)
        connection.commit()
    finally:
        connection.close()
    return written


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default=DEFAULT_OUTPUT,
        help="path of the SQLite file to write (default: %(default)s)",
    )
    parser.add_argument(
        "--node",
        default="node",
        help="Node executable to run the generator with (default: %(default)s)",
    )
    parser.add_argument(
        "--no-node",
        action="store_true",
        help="skip the contract half, which is the only part that needs Node",
    )
    arguments = parser.parse_args(argv)

    contracts = {} if arguments.no_node else generate_table_object(arguments.node)
    # Both halves bake absolute timestamps, so tests have to be able to ask when
    # "now" was when they were written. The population records it in its own
    # manifest; contracts get this key, which load_contract_rows never sees
    # because it only selects rows under the "contracts" group.
    contracts[BUILT_AT_KEY] = {"builtAtMs": int(time.time() * 1000)}
    population = fixture_population.build_table_object()

    row_count = write_gamestore(
        {
            CONTRACTS_TABLE: (contracts, CONTRACTS_ROW_GROUPS),
            NPC_TABLE: (population, NPC_ROW_GROUPS),
        },
        arguments.out,
    )
    print(
        "{} contracts, {} flights, {} pilots in {} rows -> {}".format(
            len(contracts.get("contracts") or {}),
            len(population["livingUniverseFlightsV2"]),
            len(population["livingUniverseActorsV2"]),
            row_count,
            arguments.out,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
