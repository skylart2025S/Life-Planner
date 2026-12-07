"""Atomic owner-context reads used to reject stale AI outfit rankings."""

from copy import deepcopy
import unittest
from unittest.mock import patch

from life_planner.storage import PostgresPlanner


class _Result:
    def __init__(self, rows=()):
        self.rows = list(rows)

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class _Connection:
    def __init__(self, state, on_slots):
        self.state = state
        self.on_slots = on_slots
        self.snapshot = None

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def execute(self, query, _params=()):
        if query.startswith("SET TRANSACTION"):
            # PostgreSQL pins the REPEATABLE READ snapshot at the first data read.
            self.snapshot = deepcopy(self.state)
            return _Result()
        snapshot = self.snapshot
        if "FROM lp_wardrobes" in query:
            return _Result([{"revision": snapshot["wardrobe_revision"]}])
        if "FROM lp_wardrobe_garments" in query:
            return _Result(snapshot["garments"])
        if "FROM lp_wardrobe_outfits" in query:
            return _Result(snapshot["outfits"])
        if "FROM lp_wardrobe_outfit_slots" in query:
            rows = snapshot["slots"]
            self.on_slots()
            return _Result(rows)
        if "FROM lp_account_preferences" in query:
            return _Result([snapshot["preferences"]])
        raise AssertionError(f"Unexpected query: {query}")


class OutfitContextStorageTests(unittest.TestCase):
    def test_wardrobe_and_preferences_share_one_snapshot_during_concurrent_edit(self):
        state = {
            "wardrobe_revision": 7,
            "garments": [{"id": "shirt", "name": "Linen shirt", "category": "top",
                          "color": "Blue", "occasion": "work", "available": True}],
            "outfits": [{"id": "office", "name": "Office look"}],
            "slots": [{"outfit_id": "office", "slot": "top", "garment_id": "shirt"}],
            "preferences": {"revision": 3,
                            "meal": {"dietary_restrictions": [], "allergies": [],
                                     "avoided_ingredients": [], "preferred_cuisines": []},
                            "wardrobe": {"preferred_colors": ["Blue"], "preferred_styles": []}},
        }
        edits = []

        def concurrent_edit():
            if edits:
                return
            edits.append(True)
            state["wardrobe_revision"] = 8
            state["preferences"]["revision"] = 4
            state["preferences"]["wardrobe"]["preferred_colors"] = ["Green"]

        connections = []

        def connect(*_args, **_kwargs):
            connection = _Connection(state, concurrent_edit)
            connections.append(connection)
            return connection

        planner = PostgresPlanner("postgresql://unused")
        with patch("life_planner.storage.psycopg.connect", side_effect=connect):
            wardrobe, preferences = planner.read_outfit_context("owner-hash")

        self.assertEqual(1, len(connections), "both reads must use one transaction")
        self.assertEqual(8, state["wardrobe_revision"], "the concurrent edit was injected")
        self.assertEqual(4, state["preferences"]["revision"])
        self.assertEqual(7, wardrobe.revision)
        self.assertEqual(3, preferences.revision)
        self.assertEqual(["Blue"], preferences.wardrobe["preferred_colors"])
        self.assertEqual({"top": "shirt"}, wardrobe.outfits[0]["items"])


if __name__ == "__main__":
    unittest.main()
