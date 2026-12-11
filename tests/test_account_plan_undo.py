"""Account-backed immutable history and undo contracts.

These tests use disposable PostgreSQL schemas and generated test identities.
Set PLAN_TEST_DATABASE_URL to run them against a disposable test database.
"""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timezone
import os
import unittest
from uuid import uuid4

from life_planner.demo import example_plan
from test_auth import SignedIdentityFixture
from life_planner.planning import Change, PlanItem
from life_planner.storage import _decode_changes, _encode_changes


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")
PLAN_URL = "/v1/plans/week"
WINDOW = {"from": "2026-11-23T00:00:00Z", "to": "2026-12-05T00:00:00Z"}
MOVE_THURSDAY = {"type": "move_item", "item_id": "gym",
                 "new_start": "2026-11-26T18:00:00-05:00"}
MOVE_FRIDAY = {"type": "move_item", "item_id": "gym",
               "new_start": "2026-11-27T18:00:00-05:00"}


class PersistedChangeDecoderTests(unittest.TestCase):
    def test_rejects_empty_malformed_and_foreign_owner_history(self):
        before = PlanItem("meal", "owner-a", "Lunch", "meal",
                          datetime(2026, 11, 25, 17, tzinfo=timezone.utc),
                          datetime(2026, 11, 25, 17, 30, tzinfo=timezone.utc))
        after = replace(before, start=datetime(2026, 11, 25, 18, tzinfo=timezone.utc),
                        end=datetime(2026, 11, 25, 18, 30, tzinfo=timezone.utc))
        encoded = _encode_changes((Change(before, after),))
        self.assertEqual((Change(before, after),), _decode_changes(encoded, owner="owner-a"))
        with self.assertRaises(ValueError):
            _decode_changes([], owner="owner-a")
        malformed = [{"before": encoded[0]["before"], "unexpected": encoded[0]["after"]}]
        with self.assertRaises(ValueError):
            _decode_changes(malformed, owner="owner-a")
        foreign = [{**encoded[0], "after": {**encoded[0]["after"], "user_id": "owner-b"}}]
        with self.assertRaises(ValueError):
            _decode_changes(foreign, owner="owner-a")


@unittest.skipUnless(TEST_DSN, "account undo PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class AccountPlanUndoApiTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import conninfo_to_dict, make_conninfo
        from starlette.testclient import TestClient

        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import TokenVerifier
        from life_planner.storage import migrate

        self.psycopg = psycopg
        self.sql = sql
        self.schema = "lp_undo_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(
            TEST_DSN,
            options=options + f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000",
        )
        migrate(self.dsn)
        self.client = self.enterContext(TestClient(
            create_app(self.settings(database_url=self.dsn)), raise_server_exceptions=False))
        self.alice = {"Authorization": "Bearer " + self.token()}
        self.bob = {"Authorization": "Bearer " + self.token("bob")}
        self.owner_id = TokenVerifier(self.settings()).verify(self.token())
        self.items = [{"id": item.id, "title": item.title, "kind": item.kind,
                       "start": item.start.isoformat(), "end": item.end.isoformat(),
                       "linked_to": item.linked_to, "fixed": item.fixed}
                      for item in example_plan().read_items("demo-user")]

    def drop_schema(self):
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA {} CASCADE").format(
                self.sql.Identifier(self.schema)))

    def create_plan(self, headers=None, url=PLAN_URL, items=None):
        response = self.client.post(url, headers=headers or self.alice,
                                    json={"items": self.items if items is None else items})
        self.assertEqual(201, response.status_code, response.text)
        return response.json()

    def propose_move(self, command=MOVE_THURSDAY, *, headers=None):
        response = self.client.post(PLAN_URL + "/proposals", headers=headers or self.alice,
                                    json=command)
        self.assertEqual(201, response.status_code, response.text)
        return response.json()

    def apply(self, proposal_id, key, *, headers=None):
        return self.client.post(
            PLAN_URL + f"/proposals/{proposal_id}/apply",
            headers={**(headers or self.alice), "Idempotency-Key": key},
            json={"confirmed": True},
        )

    def history(self, *, headers=None, **params):
        return self.client.get(PLAN_URL + "/history", headers=headers or self.alice,
                               params=params)

    def preview_undo(self, *, headers=None, body=None, url=None):
        target = url or (PLAN_URL + "/undo")
        return self.client.post(target, headers=headers or self.alice,
                                json={} if body is None else body)

    def read_plan(self, *, headers=None):
        return self.client.get(PLAN_URL, headers=headers or self.alice, params=WINDOW)

    def rows(self, table):
        with self.psycopg.connect(self.dsn) as connection:
            return sorted(connection.execute(
                self.sql.SQL("SELECT * FROM {}").format(self.sql.Identifier(table))).fetchall(),
                key=repr)

    def effect_snapshot(self):
        tables = ("lp_plans", "lp_items", "lp_proposals", "lp_changes", "lp_receipts",
                  "lp_outbox", "lp_undo_links")
        return {table: self.rows(table) for table in tables}

    def assert_same_public_error(self, first, second):
        self.assertEqual(first.status_code, second.status_code)
        first_error, second_error = first.json()["error"], second.json()["error"]
        self.assertEqual((first_error["code"], first_error["message"]),
                         (second_error["code"], second_error["message"]))

    def put_wardrobe(self):
        garments = [
            {"id": "work-top", "name": "Blue Shirt", "category": "top", "color": "blue",
             "occasion": "work", "available": True},
            {"id": "work-bottom", "name": "Black Pants", "category": "bottom", "color": "black",
             "occasion": "work", "available": True},
            {"id": "work-shoes", "name": "Brown Boots", "category": "shoes", "color": "brown",
             "occasion": "any", "available": True},
        ]
        outfits = [{"id": "work-look", "name": "Work Look", "items": {
            "top": "work-top", "bottom": "work-bottom", "shoes": "work-shoes"}}]
        response = self.client.put("/v1/wardrobe", headers=self.alice,
                                   json={"expected_revision": 0, "garments": garments,
                                         "outfits": outfits})
        self.assertEqual(200, response.status_code, response.text)

    def attach_work_outfit(self):
        response = self.client.put(
            PLAN_URL + "/items/gym/outfit",
            headers={**self.alice, "Idempotency-Key": "attach-before-undo"},
            json={"outfit_id": "work-look", "occasion": "work",
                  "expected_plan_revision": 0, "expected_wardrobe_revision": 1,
                  "confirmed": True},
        )
        self.assertEqual(200, response.status_code, response.text)
        return response.json()["snapshot"]

    def test_history_is_read_only_bounded_paginated_and_owner_scoped(self):
        self.create_plan()
        for command, key in ((MOVE_THURSDAY, "move-1"), (MOVE_FRIDAY, "move-2")):
            proposal = self.propose_move(command)
            self.assertEqual(200, self.apply(proposal["proposal_id"], key).status_code)
        third = self.propose_move({**MOVE_THURSDAY,
                                   "new_start": "2026-11-28T18:00:00-05:00"})
        self.assertEqual(200, self.apply(third["proposal_id"], "move-3").status_code)
        before = self.effect_snapshot()

        first = self.history(limit="2")
        self.assertEqual(200, first.status_code, first.text)
        self.assertEqual(3, first.json()["revision"])
        self.assertEqual([3, 2], [entry["applied_revision"] for entry in first.json()["entries"]])
        self.assertEqual(2, first.json()["next_before"])
        self.assertTrue(first.json()["entries"][0]["undoable"])
        self.assertGreater(first.json()["entries"][0]["change_count"], 0)
        self.assertNotIn("changes", first.json()["entries"][0])
        self.assertNotIn("user_id", first.text)
        second = self.history(limit="2", before="2")
        self.assertEqual(200, second.status_code, second.text)
        self.assertEqual([1], [entry["applied_revision"] for entry in second.json()["entries"]])
        self.assertIsNone(second.json()["next_before"])
        self.assertEqual(before, self.effect_snapshot())
        self.assertEqual(400, self.history(limit="21").status_code)

        self.create_plan(headers=self.bob)
        bob = self.history(headers=self.bob)
        self.assertEqual(200, bob.status_code, bob.text)
        self.assertEqual([], bob.json()["entries"])
        self.assertNotIn("user_id", bob.text)

    def test_no_history_and_unknown_or_foreign_plan_have_safe_responses(self):
        self.create_plan()
        no_history = self.preview_undo()
        self.assertEqual(409, no_history.status_code, no_history.text)
        self.assertEqual(0, len(self.rows("lp_proposals")))
        bob_existing = self.history(headers=self.bob)
        bob_missing = self.client.get("/v1/plans/missing/history", headers=self.bob)
        self.assertEqual(404, bob_existing.status_code)
        self.assert_same_public_error(bob_existing, bob_missing)
        undo_existing = self.preview_undo(headers=self.bob)
        undo_missing = self.preview_undo(headers=self.bob, url="/v1/plans/missing/undo")
        self.assertEqual(404, undo_existing.status_code)
        self.assert_same_public_error(undo_existing, undo_missing)

    def test_preview_is_inert_apply_restores_linked_times_and_retries_stably(self):
        self.create_plan()
        self.put_wardrobe()
        snapshot = self.attach_work_outfit()
        attached_state = self.read_plan().json()
        move = self.propose_move()
        self.assertEqual(200, self.apply(move["proposal_id"], "move-before-undo").status_code)
        before_preview = self.effect_snapshot()
        preview = self.preview_undo()
        self.assertEqual(201, preview.status_code, preview.text)
        self.assertEqual(2, preview.json()["base_revision"])
        self.assertTrue(preview.json()["changes"])
        self.assertNotIn("user_id", preview.text)
        after_preview = self.effect_snapshot()
        self.assertEqual(before_preview["lp_plans"], after_preview["lp_plans"])
        self.assertEqual(before_preview["lp_items"], after_preview["lp_items"])
        self.assertEqual(before_preview["lp_changes"], after_preview["lp_changes"])
        self.assertEqual(before_preview["lp_receipts"], after_preview["lp_receipts"])
        self.assertEqual(before_preview["lp_outbox"], after_preview["lp_outbox"])
        self.assertEqual(len(before_preview["lp_proposals"]) + 1,
                         len(after_preview["lp_proposals"]))

        response = self.apply(preview.json()["proposal_id"], "undo-stable-key")
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual(3, response.json()["applied_revision"])
        restored = self.read_plan().json()
        self.assertEqual(attached_state["items"], restored["items"])
        gym = next(item for item in restored["items"] if item["id"] == "gym")
        self.assertEqual(snapshot, gym["outfit_snapshot"])
        original_change_rows = after_preview["lp_changes"]
        self.assertEqual(original_change_rows,
                         [row for row in self.rows("lp_changes") if row in original_change_rows])
        self.assertEqual(response.json(), self.apply(
            preview.json()["proposal_id"], "undo-stable-key").json())

        # Same proposal with a new key cannot generate another undo mutation.
        duplicate = self.apply(preview.json()["proposal_id"], "undo-new-key")
        self.assertEqual(409, duplicate.status_code, duplicate.text)
        latest = self.history(limit="1").json()["entries"][0]
        self.assertEqual("undo", latest["proposal_type"])
        self.assertFalse(latest["undoable"])
        self.assertEqual(409, self.preview_undo().status_code)

    def test_undo_restores_linkage_fixed_flag_and_outfit_snapshot_from_history(self):
        from psycopg.types.json import Jsonb
        from datetime import datetime
        from life_planner.outfit_snapshot import OutfitSnapshot, OutfitSnapshotPiece
        from life_planner.planning import Change, PlanItem
        from life_planner.storage import _encode_changes

        self.create_plan()
        current = {item["id"]: PlanItem(
            id=item["id"], user_id=self.owner_id, title=item["title"], kind=item["kind"],
            start=datetime.fromisoformat(item["start"]), end=datetime.fromisoformat(item["end"]),
            linked_to=item["linked_to"], fixed=item["fixed"])
        for item in self.items}
        gym = current["gym"]
        meal = current["meal"]
        old_snapshot = OutfitSnapshot(1, "work", "old-look", "Old Look", (
            OutfitSnapshotPiece("top", "old-top", "Old Shirt", "top", "blue"),
            OutfitSnapshotPiece("bottom", "old-bottom", "Old Pants", "bottom", "black"),
            OutfitSnapshotPiece("shoes", "old-shoes", "Old Boots", "shoes", "brown"),
        ))
        before_gym = replace(gym, fixed=True, outfit_snapshot=old_snapshot)
        before_meal = replace(meal, start=datetime.fromisoformat("2026-11-25T16:00:00-05:00"),
                              end=datetime.fromisoformat("2026-11-25T16:30:00-05:00"),
                              linked_to=None, fixed=True)
        changes = (Change(before_gym, gym), Change(before_meal, meal))
        source_proposal_id = str(uuid4())
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("UPDATE lp_plans SET revision = 1 WHERE user_id = %s AND plan_id = %s",
                               (self.owner_id, "week"))
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, 0, %s, 'seed immutable fixture', 'move')""",
                (self.owner_id, "week", source_proposal_id, Jsonb(_encode_changes(changes))))
            connection.execute("""INSERT INTO lp_changes
                (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
                VALUES (%s, %s, %s, 1, %s, 'seed-history')""",
                (self.owner_id, "week", source_proposal_id, Jsonb(_encode_changes(changes))))
            connection.execute("""INSERT INTO lp_receipts
                (user_id, plan_id, idempotency_key, proposal_id, applied_revision)
                VALUES (%s, 'week', 'seed-history', %s, 1)""",
                (self.owner_id, source_proposal_id))
            connection.execute("""INSERT INTO lp_outbox
                (user_id, plan_id, proposal_id, event_id, event_type, payload)
                VALUES (%s, 'week', %s, %s, 'plan.changed', '{}'::jsonb)""",
                (self.owner_id, source_proposal_id, str(uuid4())))
        preview = self.preview_undo()
        self.assertEqual(201, preview.status_code, preview.text)
        applied = self.apply(preview.json()["proposal_id"], "restore-exact-history")
        self.assertEqual(200, applied.status_code, applied.text)
        restored = {item["id"]: item for item in self.read_plan().json()["items"]}
        self.assertTrue(restored["gym"]["fixed"])
        self.assertEqual(old_snapshot.outfit_id, restored["gym"]["outfit_snapshot"]["outfit_id"])
        self.assertTrue(restored["meal"]["fixed"])
        self.assertIsNone(restored["meal"]["linked_to"])
        self.assertEqual(datetime.fromisoformat("2026-11-25T16:00:00-05:00"),
                         datetime.fromisoformat(restored["meal"]["start"].replace("Z", "+00:00")))
        self.assertEqual(datetime.fromisoformat("2026-11-25T16:30:00-05:00"),
                         datetime.fromisoformat(restored["meal"]["end"].replace("Z", "+00:00")))
        history = self.history(limit="2").json()["entries"]
        self.assertEqual(2, len(history))
        undo_entry = next(entry for entry in history if entry["proposal_type"] == "undo")
        self.assertEqual(2, undo_entry["applied_revision"])
        with self.psycopg.connect(self.dsn) as connection:
            source = connection.execute("""SELECT changes FROM lp_changes
                WHERE user_id = %s AND plan_id = 'week' AND proposal_id = %s""",
                (self.owner_id, source_proposal_id)).fetchone()[0]
            self.assertEqual(_encode_changes(changes), source)

    def test_stale_preview_and_client_supplied_changes_cannot_mutate(self):
        self.create_plan()
        first = self.propose_move()
        self.assertEqual(200, self.apply(first["proposal_id"], "move-one").status_code)
        undo = self.preview_undo().json()
        before_unconfirmed = self.effect_snapshot()
        unconfirmed = self.client.post(
            PLAN_URL + f"/proposals/{undo['proposal_id']}/apply",
            headers={**self.alice, "Idempotency-Key": "undo-not-confirmed"},
            json={"confirmed": False},
        )
        self.assertEqual(400, unconfirmed.status_code, unconfirmed.text)
        self.assertEqual(before_unconfirmed, self.effect_snapshot())
        second = self.propose_move(MOVE_FRIDAY)
        self.assertEqual(200, self.apply(second["proposal_id"], "move-two").status_code)
        before = self.effect_snapshot()
        stale = self.apply(undo["proposal_id"], "stale-undo")
        self.assertEqual(409, stale.status_code, stale.text)
        self.assertEqual(before, self.effect_snapshot())

        before_body = self.effect_snapshot()
        malformed = self.preview_undo(body={"changes": undo["changes"], "confirmed": True})
        self.assertEqual(400, malformed.status_code, malformed.text)
        self.assertEqual(before_body, self.effect_snapshot())

    def test_corrupt_immutable_history_fails_closed_without_a_preview_or_plan_write(self):
        from psycopg.types.json import Jsonb

        self.create_plan()
        source_proposal_id = str(uuid4())
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("UPDATE lp_plans SET revision = 1 WHERE user_id = %s AND plan_id = %s",
                               (self.owner_id, "week"))
            connection.execute("""INSERT INTO lp_proposals
                (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                VALUES (%s, %s, %s, 0, %s, 'corrupt fixture', 'move')""",
                (self.owner_id, "week", source_proposal_id, Jsonb([])))
            connection.execute("""INSERT INTO lp_changes
                (user_id, plan_id, proposal_id, applied_revision, changes, idempotency_key)
                VALUES (%s, %s, %s, 1, %s, 'corrupt-history')""",
                (self.owner_id, "week", source_proposal_id, Jsonb([])))
        before = self.effect_snapshot()
        response = self.preview_undo()
        self.assertEqual(500, response.status_code, response.text)
        self.assertEqual(before, self.effect_snapshot())

    def test_competing_undo_attempts_commit_once_and_retry_is_stable(self):
        self.create_plan()
        move = self.propose_move()
        self.assertEqual(200, self.apply(move["proposal_id"], "move-one").status_code)
        undo = self.preview_undo().json()["proposal_id"]

        def confirm(key):
            return self.apply(undo, key)

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(confirm, ("undo-race-one", "undo-race-two")))
        self.assertEqual([200, 409], sorted(response.status_code for response in responses))
        successful = next(response for response in responses if response.status_code == 200)
        self.assertEqual(2, len(self.rows("lp_changes")))
        self.assertEqual(2, len(self.rows("lp_outbox")))
        self.assertEqual(1, len(self.rows("lp_undo_links")))
        retry_key = "undo-race-one" if responses[0].status_code == 200 else "undo-race-two"
        self.assertEqual(successful.json(), self.apply(undo, retry_key).json())


if __name__ == "__main__":
    unittest.main()
