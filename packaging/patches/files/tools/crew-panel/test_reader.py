"""Tests for the crew panel reader, run against the generated fixture.

    python fixture.py          # once, to build fixture-gamestore.sqlite
    python -m unittest test_reader -v

The fixture's contract records come from Living Universe's own contract
service, so these assertions pin the reader to the real record shape rather
than to a hand-written sample.
"""

import json
import os
import sqlite3
import unittest

import reader
from fixture import BUILT_AT_KEY
from gamestore_rows import CONTRACTS_TABLE, ROW_KEY_SEP, explode_to_rows
from names import NameBook

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE_DB = os.path.join(HERE, "fixture-gamestore.sqlite")


@unittest.skipUnless(
    os.path.isfile(FIXTURE_DB),
    "fixture-gamestore.sqlite is missing -- run: python fixture.py",
)
class ReadPanelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.book = NameBook.load()
        # Read the fixture as of the moment it was built. One of its contracts
        # is deliberately minutes from expiry, so a wall-clock read used to fail
        # on the file's age alone and the only cure was remembering to rebuild.
        cls.now_ms = cls._fixture_built_at_ms()
        cls.panel = reader.read_panel(FIXTURE_DB, book=cls.book, now_ms=cls.now_ms)

    @staticmethod
    def _fixture_built_at_ms():
        connection = reader.open_readonly(FIXTURE_DB)
        try:
            row = connection.execute(
                'SELECT json FROM "{}" WHERE key = ?'.format(CONTRACTS_TABLE),
                (BUILT_AT_KEY,),
            ).fetchone()
        finally:
            connection.close()
        if not row:
            raise unittest.SkipTest(
                "fixture predates the build-time marker -- run: python fixture.py"
            )
        return int(json.loads(row["json"])["builtAtMs"])

    def test_reads_every_fixture_contract(self):
        self.assertTrue(self.panel["available"], self.panel["message"])
        self.assertEqual(self.panel["errors"], [])
        self.assertEqual(len(self.panel["contracts"]), 5)

    def test_covers_both_schema_versions(self):
        versions = {contract["schemaVersion"] for contract in self.panel["contracts"]}
        self.assertEqual(versions, {1, 2})

    def test_legacy_contract_has_no_crew_roster_and_no_payroll(self):
        legacy = self._contract_by_version(1)
        self.assertFalse(legacy["crew"]["isCrew"])
        self.assertEqual(legacy["crew"]["members"], [])
        self.assertEqual(legacy["money"]["payrollPerHour"], 0.0)
        self.assertFalse(legacy["cargo"]["hasDetail"])

    def test_crew_contract_roster_matches_the_catalog(self):
        barge = self._contract_by_crew_type("barge_crew")
        # 3 Retrievers, 1 Porpoise, 1 Miasmos -- docs/CREW-PANEL.md tier table.
        self.assertEqual(barge["crew"]["total"], 5)
        self.assertEqual(barge["money"]["payrollPerHour"], 1_500_000.0)
        hulls = sorted(member["shipTypeName"] for member in barge["crew"]["members"])
        self.assertEqual(
            hulls, ["Miasmos", "Porpoise", "Retriever", "Retriever", "Retriever"]
        )

    def test_orders_and_states_are_labelled(self):
        barge = self._contract_by_crew_type("barge_crew")
        self.assertEqual(barge["order"], "support_mining")
        self.assertEqual(barge["orderLabel"], "Mining")
        paused = self._contract_by_crew_type("venture_crew")
        self.assertEqual(paused["state"], "paused")
        self.assertEqual(paused["stateLabel"], "Paused")
        self.assertTrue(paused["isActive"], "paused contracts still count as active")

    def test_hull_loss_counts_on_the_contract_not_the_roster(self):
        """recordHullLoss() bumps the contract counter and leaves members alone.

        Member `state: "lost"` is set by the runtime, not by this call, so the
        two figures move independently. The panel shows both.
        """
        venture = self._contract_by_crew_type("venture_crew")
        self.assertEqual(venture["crew"]["hullLosses"], 1)
        self.assertEqual(venture["crew"]["lost"], 0)
        self.assertEqual(venture["crew"]["alive"], venture["crew"]["total"])
        self.assertEqual(self.panel["totals"]["hullLosses"], 1)

    def test_names_resolve_to_real_places(self):
        if not self.book.loaded:
            self.skipTest("names.json is missing -- run: node build_names.js names.json")
        barge = self._contract_by_crew_type("barge_crew")
        self.assertEqual(barge["location"]["currentSystem"]["name"], "Jita")
        self.assertEqual(barge["location"]["currentSystem"]["region"], "The Forge")
        self.assertEqual(
            barge["location"]["homeStation"]["name"],
            "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
        )

    def test_expiring_contract_reports_a_short_remaining_time(self):
        rorqual = self._contract_by_crew_type("rorqual_industrial_division")
        remaining_ms = rorqual["time"]["expiresInMs"]
        self.assertIsNotNone(remaining_ms)
        self.assertGreater(remaining_ms, 0)
        self.assertLess(remaining_ms, 20 * 60 * 1000)

    def test_totals_sum_the_active_contracts(self):
        totals = self.panel["totals"]
        active = [c for c in self.panel["contracts"] if c["isActive"]]
        self.assertEqual(totals["activeCount"], len(active))
        self.assertAlmostEqual(
            totals["payrollPerHour"],
            sum(c["money"]["payrollPerHour"] for c in active),
        )
        # venture 250k + barge 1.5M + exhumer security 8M + rorqual 72M.
        self.assertEqual(totals["payrollPerHour"], 81_750_000.0)

    def test_money_is_reported_as_uncharged(self):
        for contract in self.panel["contracts"]:
            self.assertFalse(
                contract["money"]["charged"],
                "the hireling economy is not implemented; nothing is billed",
            )

    def test_notional_accrual_tracks_the_quoted_rate(self):
        panel = reader.read_panel(FIXTURE_DB, book=self.book, now_ms=self.now_ms)
        rorqual = next(
            c for c in panel["contracts"]
            if c["crewTypeID"] == "rorqual_industrial_division"
        )
        expected = rorqual["money"]["payrollPerHour"] * (
            rorqual["money"]["elapsedMs"] / reader.HOUR_MS
        )
        self.assertAlmostEqual(rorqual["money"]["notionalAccrued"], expected, places=3)
        # It was hired ~23h49m ago, so the notional figure is nearly a full day.
        self.assertGreater(rorqual["money"]["notionalAccrued"], 23 * 72_000_000)

    def _contract_by_version(self, schema_version):
        return next(
            c for c in self.panel["contracts"] if c["schemaVersion"] == schema_version
        )

    def _contract_by_crew_type(self, crew_type_id):
        return next(
            c for c in self.panel["contracts"] if c["crewTypeID"] == crew_type_id
        )


class DegradedInputTest(unittest.TestCase):
    """The panel has to stay up when the data does not."""

    def test_missing_database_is_reported_not_raised(self):
        panel = reader.read_panel(os.path.join(HERE, "does-not-exist.sqlite"))
        self.assertFalse(panel["available"])
        self.assertIn("No game store", panel["message"])

    def test_missing_table_is_reported_as_living_universe_off(self):
        path = os.path.join(HERE, "test-empty.sqlite")
        self._write_db(path, create_table=False)
        try:
            panel = reader.read_panel(path)
            self.assertFalse(panel["available"])
            self.assertIn("industrialHirelingsEnabled", panel["message"])
        finally:
            os.unlink(path)

    def test_empty_table_prompts_the_hire_command(self):
        path = os.path.join(HERE, "test-empty-table.sqlite")
        self._write_db(path, create_table=True)
        try:
            panel = reader.read_panel(path)
            self.assertTrue(panel["available"])
            self.assertEqual(panel["contracts"], [])
            self.assertIn("/hireling hire crew", panel["message"])
        finally:
            os.unlink(path)

    def test_one_unparseable_row_does_not_lose_the_others(self):
        path = os.path.join(HERE, "test-corrupt.sqlite")
        rows = explode_to_rows(
            {"contracts": {"good": {"contractID": "good", "serial": 1, "state": "active"}}},
            ("contracts",),
        )
        connection = sqlite3.connect(path)
        try:
            connection.execute(
                'CREATE TABLE "{}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)'.format(
                    CONTRACTS_TABLE
                )
            )
            import json as json_module
            for key, value in rows.items():
                connection.execute(
                    'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(CONTRACTS_TABLE),
                    (key, json_module.dumps(value)),
                )
            connection.execute(
                'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(CONTRACTS_TABLE),
                ("contracts" + ROW_KEY_SEP + "broken", "{not json"),
            )
            connection.commit()
        finally:
            connection.close()

        try:
            panel = reader.read_panel(path)
            self.assertTrue(panel["available"])
            self.assertEqual(len(panel["contracts"]), 1)
            self.assertEqual(len(panel["errors"]), 1)
            self.assertEqual(panel["errors"][0]["contractID"], "broken")
        finally:
            os.unlink(path)

    def test_reader_cannot_write(self):
        """mode=ro is enforced by SQLite, not by this module's good manners."""
        path = os.path.join(HERE, "test-readonly.sqlite")
        self._write_db(path, create_table=True)
        try:
            connection = reader.open_readonly(path)
            with self.assertRaises(sqlite3.OperationalError):
                connection.execute(
                    'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(CONTRACTS_TABLE),
                    ("contracts", "{}"),
                )
            connection.close()
        finally:
            os.unlink(path)

    @staticmethod
    def _write_db(path, create_table):
        if os.path.exists(path):
            os.unlink(path)
        connection = sqlite3.connect(path)
        try:
            if create_table:
                connection.execute(
                    'CREATE TABLE "{}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)'.format(
                        CONTRACTS_TABLE
                    )
                )
            else:
                connection.execute("CREATE TABLE somethingElse (key TEXT)")
            connection.commit()
        finally:
            connection.close()


if __name__ == "__main__":
    unittest.main()
