"""Tests for the local-space reader, run against the generated fixture.

    python fixture.py          # once, to build fixture-gamestore.sqlite
    python -m unittest test_bots -v

The fixture population is hand-built rather than generated -- see
``fixture_population.py`` for why -- so these tests pin two different things.
``ActivityRulesTest`` pins the pure functions against the branch order in
``resolveFlightAssignment``, which is the part that would silently diverge from
the server. The rest pin the reader against the record shape.
"""

import json
import os
import sqlite3
import unittest

import bots
import fixture_population as pop
from gamestore_rows import FLIGHTS_GROUP, NPC_TABLE, ROW_KEY_SEP
from names import NameBook

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE_DB = os.path.join(HERE, "fixture-gamestore.sqlite")


class ActivityRulesTest(unittest.TestCase):
    """The two functions this tool reimplements from livingUniverseRuntime.js.

    Order of the tests matters there and it matters here: an encounter outranks
    a camp, a camp outranks the family's own default job. Getting the order
    wrong would put a believable but wrong word on a card.
    """

    def test_family_defaults(self):
        for family, expected in [
            ("miner", "mining"),
            ("police", "patrol"),
            ("convoy", "escort"),
            ("pirate", "raiding"),
            ("shuttle", "courier"),
            ("hauler", "hauler"),
        ]:
            self.assertEqual(bots.flight_activity({"family": family}), expected)

    def test_freight_job_beats_the_family_default(self):
        self.assertEqual(
            bots.flight_activity({"family": "hauler", "freightJobID": "LEF-1"}),
            "freight",
        )

    def test_camping_beats_freight_and_the_family_default(self):
        self.assertEqual(
            bots.flight_activity({
                "family": "pirate",
                "freightJobID": "LEF-1",
                "roamingGroupID": "g1",
                "roamingPhase": "camping",
            }),
            "gate_camp",
        )

    def test_roaming_splits_on_family(self):
        roaming = {"roamingGroupID": "g1", "roamingPhase": "transit"}
        self.assertEqual(
            bots.flight_activity(dict(roaming, family="pirate")), "roaming"
        )
        self.assertEqual(
            bots.flight_activity(dict(roaming, family="police")), "counter_roam"
        )

    def test_an_encounter_beats_everything(self):
        self.assertEqual(
            bots.flight_activity({
                "family": "pirate",
                "encounterID": "LUC-1",
                "roamingGroupID": "g1",
                "roamingPhase": "camping",
                "freightJobID": "LEF-1",
            }),
            "combat",
        )

    def test_a_pirate_on_campaign_is_in_combat(self):
        self.assertEqual(
            bots.flight_activity({"family": "pirate", "campaignID": "tama"}),
            "combat",
        )
        # A hauler on the same campaign route is not.
        self.assertEqual(
            bots.flight_activity({"family": "hauler", "campaignID": "tama"}),
            "hauler",
        )

    def test_every_activity_has_a_label(self):
        """A missing label would print a raw key like "counter_roam" on a card.

        "hauler" is in this list because resolveFlightAssignment's fallback is
        the family name, and hauler is the one family with no mapping of its
        own. A hauler between freight jobs really does report "hauler".
        """
        for activity in (
            "combat", "gate_camp", "counter_roam", "roaming", "freight",
            "mining", "patrol", "escort", "raiding", "courier", "hauler", "idle",
        ):
            self.assertIn(activity, bots.ACTIVITY_LABELS)

    def test_every_family_the_population_builds_resolves_to_a_labelled_activity(self):
        """The six families in buildPopulationPlan, none of them unlabelled."""
        for family in ("hauler", "shuttle", "miner", "police", "pirate", "convoy"):
            activity = bots.flight_activity({"family": family})
            self.assertIn(activity, bots.ACTIVITY_LABELS, family)

    def test_every_phase_has_a_label(self):
        """The 20 states of PHASE in livingUniverseRuntime.js."""
        for phase in (
            "docked", "virtual_departure", "virtual_transit", "virtual_crossing",
            "virtual_station_approach", "virtual_duty_departure",
            "virtual_duty_return", "duty", "station_departure", "aligning",
            "gate_arrival", "warping_to_gate", "warping_across_system",
            "warping_to_station", "warping_to_duty", "duty_live",
            "returning_to_station", "gate_dwell", "station_dwell",
        ):
            self.assertIn(phase, bots.PHASE_LABELS)

    def test_presence_mirrors_resolve_actor_presence(self):
        self.assertEqual(
            bots.flight_presence({"phase": "docked", "materialized": False}), "docked"
        )
        self.assertEqual(
            bots.flight_presence({"phase": "duty_live", "materialized": True}),
            "physical",
        )
        self.assertEqual(
            bots.flight_presence({"phase": "virtual_transit", "materialized": False}),
            "virtual",
        )
        # A materialized flight that still reads phase "docked" is in space:
        # resolveActorPresence tests materialized first for exactly this case.
        self.assertEqual(
            bots.flight_presence({"phase": "docked", "materialized": True}),
            "physical",
        )

    def test_a_junk_record_does_not_raise(self):
        self.assertEqual(bots.flight_activity(None), "idle")
        self.assertEqual(bots.flight_activity({}), "idle")
        self.assertEqual(bots.flight_presence(None), "virtual")


@unittest.skipUnless(
    os.path.isfile(FIXTURE_DB),
    "fixture-gamestore.sqlite is missing -- run: python fixture.py",
)
class ReadSystemTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.book = NameBook.load()
        # Read as of the moment the fixture was built, not as of now. The
        # fixture bakes in absolute timestamps, so a wall-clock read would make
        # every age and every "due in" assertion fail on the fixture's age
        # alone -- which is the trap test_reader's expiry test still sits in.
        cls.now_ms = cls._fixture_built_at_ms()
        cls.panel = bots.read_system(
            FIXTURE_DB, pop.JITA, book=cls.book, now_ms=cls.now_ms
        )

    @staticmethod
    def _fixture_built_at_ms():
        connection = bots.open_readonly(FIXTURE_DB)
        try:
            manifest = bots.load_manifest(connection)
        finally:
            connection.close()
        return int(manifest["snapshotUpdatedAtMs"]) + pop.SNAPSHOT_AGE_MS

    def flight(self, flight_id):
        return next(
            flight for flight in self.panel["flights"]
            if flight["flightID"] == flight_id
        )

    def test_reads_only_the_chosen_system(self):
        self.assertTrue(self.panel["available"], self.panel["message"])
        self.assertEqual(self.panel["errors"], [])
        # 8 flights in the fixture, one of them in Sukirah.
        self.assertEqual(len(self.panel["flights"]), 7)
        self.assertNotIn(
            "living_flight_8",
            [flight["flightID"] for flight in self.panel["flights"]],
        )

    def test_the_system_is_named(self):
        if not self.book.loaded:
            self.skipTest("names.json is missing -- run: node build_names.js names.json")
        self.assertEqual(self.panel["system"]["name"], "Jita")
        self.assertEqual(self.panel["system"]["region"], "The Forge")

    def test_activities_come_through_labelled(self):
        self.assertEqual(self.flight("living_flight_1")["activity"], "mining")
        self.assertEqual(self.flight("living_flight_1")["activityLabel"], "Mining")
        self.assertEqual(self.flight("living_flight_2")["activity"], "freight")
        self.assertEqual(self.flight("living_flight_3")["activity"], "gate_camp")
        self.assertEqual(self.flight("living_flight_4")["activity"], "counter_roam")
        self.assertEqual(self.flight("living_flight_5")["activity"], "combat")
        self.assertEqual(self.flight("living_flight_6")["activity"], "courier")

    def test_phases_come_through_labelled(self):
        self.assertEqual(self.flight("living_flight_1")["phaseLabel"], "Working, on grid")
        self.assertEqual(self.flight("living_flight_2")["phaseLabel"], "In transit")
        self.assertEqual(self.flight("living_flight_6")["phaseLabel"], "Docked")

    def test_the_materialized_flight_is_the_only_real_ship(self):
        """The headline distinction: on grid versus bookkeeping.

        Nothing in the EVE client tells a player which pilots in Local are real
        ships, so getting this wrong would be worse than not showing it.
        """
        physical = [
            flight["flightID"] for flight in self.panel["flights"]
            if flight["physical"]
        ]
        self.assertEqual(physical, ["living_flight_1"])
        self.assertEqual(self.panel["totals"]["physicalPilots"], 4)
        for pilot in self.flight("living_flight_1")["pilots"]:
            self.assertEqual(pilot["state"], "materialized")

    def test_docked_pilots_are_not_in_local(self):
        docked = self.flight("living_flight_6")
        self.assertTrue(docked["docked"])
        self.assertFalse(docked["inLocal"])
        self.assertEqual(self.panel["totals"]["dockedPilots"], 1)
        self.assertEqual(self.panel["totals"]["dockedFlights"], 1)

    def test_belt_and_gate_names_resolve(self):
        if not self.book.has_hulls:
            self.skipTest("names.json predates belts -- rebuild it")
        mining = self.flight("living_flight_1")["job"]
        self.assertEqual(mining["kind"], "mining")
        self.assertEqual(mining["belt"]["name"], "Sukirah IX - Asteroid Belt 2")
        self.assertEqual(mining["cycleNumber"], 7)
        self.assertEqual(mining["status"], "pending")
        camp = self.flight("living_flight_3")["job"]
        self.assertEqual(camp["kind"], "camp")
        self.assertEqual(camp["gate"]["name"], "Stargate (Tama)")

    def test_hull_names_resolve(self):
        if not self.book.has_hulls:
            self.skipTest("names.json predates hulls -- rebuild it")
        hulls = {
            pilot["hull"]["name"]
            for pilot in self.flight("living_flight_1")["pilots"]
        }
        self.assertEqual(hulls, {"Venture"})
        self.assertEqual(
            self.flight("living_flight_3")["pilots"][0]["hull"]["name"], "Gila"
        )

    def test_a_freight_job_keeps_its_reference(self):
        job = self.flight("living_flight_2")["job"]
        self.assertEqual(job["kind"], "freight")
        self.assertEqual(job["reference"], "LEF-000001-fixture")

    def test_pilot_history_survives(self):
        pilot = self.flight("living_flight_2")["pilots"][0]
        self.assertEqual(pilot["name"], "Assilik Yemous")
        self.assertEqual(pilot["tripsCompleted"], 29)
        self.assertEqual(pilot["losses"], 0)
        self.assertTrue(pilot["characterID"] > 0)
        lost = self.flight("living_flight_5")["pilots"][0]
        self.assertEqual(lost["losses"], 1)

    def test_a_flight_whose_pilots_are_missing_is_still_reported(self):
        """An actorID with no row must cost the roster, not the flight."""
        orphan = self.flight("living_flight_7")
        self.assertEqual(orphan["pilotCount"], 0)
        self.assertEqual(orphan["pilots"], [])
        self.assertEqual(self.panel["errors"], [])

    def test_pirates_are_flagged_hostile(self):
        self.assertTrue(self.flight("living_flight_3")["hostile"])
        self.assertFalse(self.flight("living_flight_4")["hostile"])
        # 3 camping plus 2 fighting; both are in space.
        self.assertEqual(self.panel["totals"]["hostilePilots"], 5)

    def test_totals_count_pilots_not_flights(self):
        totals = self.panel["totals"]
        self.assertEqual(totals["flightCount"], 7)
        self.assertEqual(totals["pilotCount"], 13)
        self.assertEqual(totals["inSpacePilots"], 12)
        self.assertEqual(totals["dockedPilots"], 1)
        self.assertEqual(totals["campingFlights"], 1)
        self.assertEqual(
            totals["pilotCount"], totals["inSpacePilots"] + totals["dockedPilots"]
        )
        # The activity tally covers in-space pilots only, so it is one shuttle
        # short of pilotCount.
        self.assertEqual(sum(totals["activities"].values()), totals["inSpacePilots"])

    def test_encounters_are_filtered_to_this_system_and_to_the_unresolved(self):
        ids = [fight["encounterID"] for fight in self.panel["encounters"]]
        self.assertEqual(ids, ["LUC-FIXTURE-1"])
        fight = self.panel["encounters"][0]
        self.assertEqual(fight["phase"], "active")
        self.assertEqual(fight["attackerCount"], 2)
        self.assertEqual(fight["defenderCount"], 2)
        self.assertEqual(fight["victimCount"], 1)
        self.assertTrue(fight["distressBeaconActive"])
        self.assertEqual(self.panel["totals"]["activeEncounters"], 1)

    def test_the_snapshot_reports_its_own_age(self):
        snapshot = self.panel["snapshot"]
        self.assertTrue(snapshot["complete"])
        self.assertEqual(snapshot["generation"], 12)
        # Manifest counts are cluster-wide, not this system's: 8 flights and 15
        # pilots exist, 7 flights and 13 pilots are here.
        self.assertEqual(snapshot["flightCount"], 8)
        self.assertEqual(snapshot["actorCount"], 15)
        self.assertEqual(self.panel["totals"]["flightCount"], 7)
        self.assertEqual(snapshot["ageMs"], pop.SNAPSHOT_AGE_MS)
        self.assertFalse(snapshot["stale"], "8 s is well inside the 30 s ceiling")

    def test_a_snapshot_older_than_twice_the_ceiling_is_flagged_stale(self):
        """What a stopped or restarting server looks like from here."""
        panel = bots.read_system(
            FIXTURE_DB, pop.JITA, book=self.book,
            now_ms=self.now_ms + 5 * bots.MAX_PERSIST_INTERVAL_MS,
        )
        self.assertTrue(panel["snapshot"]["stale"])
        self.assertTrue(panel["available"], "stale is a warning, not a failure")

    def test_in_space_sorts_before_docked_and_real_ships_sort_first(self):
        order = [flight["flightID"] for flight in self.panel["flights"]]
        self.assertEqual(order[0], "living_flight_1", "the one real ship leads")
        self.assertEqual(order[-1], "living_flight_6", "docked sinks to the bottom")

    def test_nothing_counts_down(self):
        """dueInMs is exposed; a countdown target is not.

        The snapshot can be 30 s old, so a ticking countdown would go negative
        and read as a bug. The page prints "due 4m ago" from a static read
        instead, and that only works if the reader hands it a delta rather than
        an absolute the browser would tick.
        """
        for flight in self.panel["flights"]:
            self.assertIn("dueInMs", flight)
            self.assertIn("dueAtMs", flight)
        # Read as of build time, every fixture flight is 90 s from its next
        # step. Read a minute later they would all be overdue, and that is the
        # normal look of a snapshot the server has moved on from.
        self.assertEqual(self.flight("living_flight_2")["dueInMs"], 90_000)
        later = bots.read_system(
            FIXTURE_DB, pop.JITA, book=self.book, now_ms=self.now_ms + 120_000,
        )
        overdue = next(
            flight for flight in later["flights"]
            if flight["flightID"] == "living_flight_2"
        )
        self.assertLess(overdue["dueInMs"], 0)


@unittest.skipUnless(
    os.path.isfile(FIXTURE_DB),
    "fixture-gamestore.sqlite is missing -- run: python fixture.py",
)
class ReadOverviewTest(unittest.TestCase):
    def test_tallies_every_system(self):
        overview = bots.read_overview(FIXTURE_DB, book=NameBook.load())
        self.assertTrue(overview["available"], overview["message"])
        self.assertEqual(overview["systemsWithTraffic"], 2)
        counts = {
            row["system"]["id"]: row["flights"] for row in overview["busiest"]
        }
        self.assertEqual(counts[pop.JITA], 7)
        self.assertEqual(counts[pop.SUKIRAH], 1)

    def test_busiest_first(self):
        overview = bots.read_overview(FIXTURE_DB, book=NameBook.load())
        flights = [row["flights"] for row in overview["busiest"]]
        self.assertEqual(flights, sorted(flights, reverse=True))

    def test_counts_pirate_flights_separately(self):
        overview = bots.read_overview(FIXTURE_DB, book=NameBook.load())
        jita = next(
            row for row in overview["busiest"] if row["system"]["id"] == pop.JITA
        )
        self.assertEqual(jita["pirateFlights"], 2)


class DegradedInputTest(unittest.TestCase):
    """The tab has to stay up when the data does not."""

    def test_no_system_chosen_is_a_prompt_not_a_failure(self):
        panel = bots.read_system(FIXTURE_DB, 0)
        self.assertFalse(panel["available"])
        self.assertIn("Pick a solar system", panel["message"])

    def test_missing_database_is_reported_not_raised(self):
        panel = bots.read_system(os.path.join(HERE, "does-not-exist.sqlite"), 30000142)
        self.assertFalse(panel["available"])
        self.assertIn("No game store", panel["message"])

    def test_missing_table_reads_as_living_universe_off(self):
        path = os.path.join(HERE, "test-bots-no-table.sqlite")
        self._write_db(path, rows=None)
        try:
            panel = bots.read_system(path, 30000142)
            self.assertFalse(panel["available"])
            self.assertIn("livingUniverseEnabled", panel["message"])
        finally:
            os.unlink(path)

    def test_a_table_with_no_manifest_says_so(self):
        path = os.path.join(HERE, "test-bots-no-manifest.sqlite")
        self._write_db(path, rows={})
        try:
            panel = bots.read_system(path, 30000142)
            self.assertFalse(panel["available"])
            self.assertIn("never been written", panel["message"])
        finally:
            os.unlink(path)

    def test_an_empty_system_is_a_real_answer(self):
        panel = bots.read_system(FIXTURE_DB, 30000001)
        self.assertTrue(panel["available"])
        self.assertEqual(panel["flights"], [])
        self.assertIn("No ambient traffic", panel["message"])

    def test_one_unparseable_flight_row_does_not_lose_the_others(self):
        """A corrupt row costs a card, not the system.

        This is the test that caught the bug it now guards. json_extract does
        not return null for malformed JSON -- it raises, and the exception takes
        down the whole query, so one bad row read as an empty system. The
        json_valid guard in load_flights_for_system is what fixes it, and the
        separate json_valid sweep is what still reports the bad row instead of
        quietly dropping it.
        """
        path = os.path.join(HERE, "test-bots-corrupt.sqlite")
        good = pop.build_table_object()
        self._write_db(path, rows=self._explode(good))
        connection = sqlite3.connect(path)
        try:
            connection.execute(
                'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(NPC_TABLE),
                (FLIGHTS_GROUP + ROW_KEY_SEP + "broken", "{not json"),
            )
            connection.commit()
        finally:
            connection.close()
        try:
            panel = bots.read_system(path, pop.JITA)
            self.assertTrue(panel["available"])
            self.assertEqual(len(panel["flights"]), 7)
            self.assertEqual([error["id"] for error in panel["errors"]], ["broken"])
            # And the whole-population scan survives it too.
            overview = bots.read_overview(path)
            self.assertTrue(overview["available"])
            self.assertEqual(overview["systemsWithTraffic"], 2)
        finally:
            os.unlink(path)

    def test_the_reader_cannot_write(self):
        """mode=ro is enforced by SQLite, not by this module's good manners."""
        path = os.path.join(HERE, "test-bots-readonly.sqlite")
        self._write_db(path, rows={})
        try:
            connection = bots.open_readonly(path)
            with self.assertRaises(sqlite3.OperationalError):
                connection.execute(
                    'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(NPC_TABLE),
                    ("whatever", "{}"),
                )
            connection.close()
        finally:
            os.unlink(path)

    @staticmethod
    def _explode(table_object):
        from gamestore_rows import NPC_ROW_GROUPS, explode_to_rows
        return explode_to_rows(table_object, NPC_ROW_GROUPS)

    @staticmethod
    def _write_db(path, rows):
        """rows None means "wrong table entirely"; {} means empty right table."""
        if os.path.exists(path):
            os.unlink(path)
        connection = sqlite3.connect(path)
        try:
            if rows is None:
                connection.execute("CREATE TABLE somethingElse (key TEXT)")
            else:
                connection.execute(
                    'CREATE TABLE "{}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)'
                    .format(NPC_TABLE)
                )
                for key, value in rows.items():
                    connection.execute(
                        'INSERT INTO "{}" (key, json) VALUES (?, ?)'.format(NPC_TABLE),
                        (key, json.dumps(value, separators=(",", ":"))),
                    )
            connection.commit()
        finally:
            connection.close()


if __name__ == "__main__":
    unittest.main()
