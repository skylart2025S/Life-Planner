"""Owner-scoped preview, confirmation, history, and undo for adding one plan item.

Set PLAN_TEST_DATABASE_URL to a disposable PostgreSQL database to run the API and
transaction integration cases. A missing DSN skips only those integration cases.
"""

import os
import unittest
from datetime import datetime, timedelta
from uuid import uuid4

from tests.test_auth import SignedIdentityFixture


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")
PLAN_ID = "append-plan"
PLAN_URL = f"/v1/plans/{PLAN_ID}"
WINDOW = {"from": "2026-12-12T00:00:00Z", "to": "2026-12-13T00:00:00Z"}


def item_payload(item_id="added", start="2026-12-12T14:00:00Z"):
    end = (datetime.fromisoformat(start.replace("Z", "+00:00")) + timedelta(hours=1))
    end = end.isoformat().replace("+00:00", "Z")
    return {"id": item_id, "title": "Library", "kind": "event",
            "start": start, "end": end, "linked_to": None, "fixed": False}


class AddItemRequestSchemaTests(unittest.TestCase):
    def test_add_item_request_is_strict_and_requires_a_root_item(self):
        from apps.api.models import AddPlanItemProposalRequest

        valid = {"type": "add_item", "expected_revision": 0,
                 "item": item_payload()}
        self.assertEqual("added", AddPlanItemProposalRequest.model_validate(valid).item.id)
        for invalid in (
            {**valid, "extra": "ignored"},
            {**valid, "confirmed": True},
            {**valid, "expected_revision": True},
            {**valid, "expected_revision": 2**63 - 1},
            {**valid, "item": {**valid["item"], "linked_to": "parent"}},
            {**valid, "item": {**valid["item"], "outfit_snapshot": {}}},
            {**valid, "item": {**valid["item"], "fixed": 0}},
            {**valid, "item": {**valid["item"], "end": valid["item"]["start"]}},
        ):
            with self.subTest(body=invalid), self.assertRaises(ValueError):
                AddPlanItemProposalRequest.model_validate(invalid)


@unittest.skipUnless(TEST_DSN, "plan item-add PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class PlanItemAddApiTests(SignedIdentityFixture, unittest.TestCase):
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
        self.schema = "lp_item_add_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options +
                                 f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        migrate(self.dsn)
        self.client = self.enterContext(TestClient(
            create_app(self.settings(database_url=self.dsn)), raise_server_exceptions=False))
        self.alice = {"Authorization": "Bearer " + self.token()}
        self.bob = {"Authorization": "Bearer " + self.token("bob")}
        self.owner_id = TokenVerifier(self.settings()).verify(self.token())

    def drop_schema(self):
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA {} CASCADE").format(
                self.sql.Identifier(self.schema)))

    def create_plan(self, *, items=(), headers=None, plan_id=PLAN_ID):
        response = self.client.post(f"/v1/plans/{plan_id}", headers=headers or self.alice,
                                    json={"items": list(items)})
        self.assertEqual(201, response.status_code, response.text)
        return response.json()

    def propose(self, *, item=None, expected_revision=0, headers=None, plan_id=PLAN_ID):
        return self.client.post(
            f"/v1/plans/{plan_id}/proposals/items", headers=headers or self.alice,
            json={"type": "add_item", "expected_revision": expected_revision,
                  "item": item or item_payload()})

    def apply(self, proposal_id, key, *, headers=None, confirmed=True, plan_id=PLAN_ID):
        return self.client.post(
            f"{PLAN_URL if plan_id == PLAN_ID else f'/v1/plans/{plan_id}'}/proposals/{proposal_id}/apply",
            headers={**(headers or self.alice), "Idempotency-Key": key},
            json={"confirmed": confirmed})

    def rows(self, table):
        with self.psycopg.connect(self.dsn) as connection:
            return sorted(connection.execute(
                self.sql.SQL("SELECT * FROM {}").format(self.sql.Identifier(table))).fetchall(),
                key=repr)

    def effects(self):
        return {table: self.rows(table) for table in (
            "lp_plans", "lp_items", "lp_proposals", "lp_changes", "lp_receipts",
            "lp_outbox", "lp_undo_links")}

    def read_plan(self, *, headers=None):
        return self.client.get(f"/v1/plans/{PLAN_ID}", headers=headers or self.alice,
                               params=WINDOW)

    def test_preview_is_inert_confirm_is_idempotent_and_history_is_undoable(self):
        self.create_plan()
        before = self.effects()
        preview = self.propose()
        self.assertEqual(201, preview.status_code, preview.text)
        proposal = preview.json()
        self.assertEqual(0, proposal["base_revision"])
        self.assertEqual(1, len(proposal["changes"]))
        change = proposal["changes"][0]
        self.assertIsNone(change["before"])
        added = change["after"]
        self.assertEqual({"id": "added", "title": "Library", "kind": "event",
                          "linked_to": None, "fixed": False,
                          "outfit_snapshot": None, "meal_snapshot": None},
                         {key: value for key, value in added.items()
                          if key not in ("start", "end")})
        self.assertEqual(datetime.fromisoformat("2026-12-12T14:00:00+00:00"),
                         datetime.fromisoformat(added["start"].replace("Z", "+00:00")))
        self.assertEqual(datetime.fromisoformat("2026-12-12T15:00:00+00:00"),
                         datetime.fromisoformat(added["end"].replace("Z", "+00:00")))
        after_preview = self.effects()
        for table in ("lp_plans", "lp_items", "lp_changes", "lp_receipts", "lp_outbox"):
            self.assertEqual(before[table], after_preview[table])
        self.assertEqual(len(before["lp_proposals"]) + 1, len(after_preview["lp_proposals"]))

        unconfirmed = self.apply(proposal["proposal_id"], "add-once", confirmed=False)
        self.assertEqual(400, unconfirmed.status_code, unconfirmed.text)
        missing_key = self.client.post(
            f"{PLAN_URL}/proposals/{proposal['proposal_id']}/apply",
            headers=self.alice, json={"confirmed": True})
        self.assertEqual(400, missing_key.status_code, missing_key.text)
        applied = self.apply(proposal["proposal_id"], "add-once")
        self.assertEqual(200, applied.status_code, applied.text)
        self.assertEqual(1, applied.json()["applied_revision"])
        self.assertEqual(applied.json(), self.apply(proposal["proposal_id"], "add-once").json())
        plan = self.read_plan()
        self.assertEqual(200, plan.status_code, plan.text)
        self.assertEqual(1, len(plan.json()["items"]))
        saved = plan.json()["items"][0]
        self.assertEqual({"id": "added", "title": "Library", "kind": "event",
                          "linked_to": None, "fixed": False,
                          "outfit_snapshot": None, "meal_snapshot": None},
                         {key: value for key, value in saved.items()
                          if key not in ("start", "end")})
        self.assertEqual(datetime.fromisoformat("2026-12-12T14:00:00+00:00"),
                         datetime.fromisoformat(saved["start"].replace("Z", "+00:00")))
        self.assertEqual(datetime.fromisoformat("2026-12-12T15:00:00+00:00"),
                         datetime.fromisoformat(saved["end"].replace("Z", "+00:00")))
        history = self.client.get(f"{PLAN_URL}/history", headers=self.alice)
        self.assertEqual("item_add", history.json()["entries"][0]["proposal_type"])
        self.assertTrue(history.json()["entries"][0]["undoable"])

        undo = self.client.post(f"{PLAN_URL}/undo", headers=self.alice, json={})
        self.assertEqual(201, undo.status_code, undo.text)
        self.assertEqual({"before": plan.json()["items"][0],
                          "after": None}, undo.json()["changes"][0])
        undone = self.apply(undo.json()["proposal_id"], "undo-once")
        self.assertEqual(200, undone.status_code, undone.text)
        self.assertEqual(2, undone.json()["applied_revision"])
        self.assertNotIn("added", {entry["id"] for entry in self.read_plan().json()["items"]})
        history = self.client.get(f"{PLAN_URL}/history", headers=self.alice)
        self.assertEqual("undo", history.json()["entries"][0]["proposal_type"])
        self.assertEqual("item_add", history.json()["entries"][1]["proposal_type"])

    def test_stale_duplicate_conflicting_and_malformed_requests_do_not_partially_write(self):
        self.create_plan(items=[{
            "id": "existing", "title": "Work", "kind": "event",
            "start": "2026-12-12T09:00:00Z", "end": "2026-12-12T10:00:00Z",
            "linked_to": None, "fixed": False,
        }])
        initial = self.effects()
        self.assertEqual(409, self.propose(expected_revision=1).status_code)
        self.assertEqual(initial, self.effects())
        self.assertEqual(409, self.propose(item=item_payload("collision", "2026-12-12T09:30:00Z")).status_code)
        self.assertEqual(initial, self.effects())
        self.assertEqual(400, self.propose(item=item_payload("existing")).status_code)
        self.assertEqual(initial, self.effects())
        malformed = {"type": "add_item", "expected_revision": 0,
                     "item": {**item_payload("bad"), "linked_to": "existing"}}
        response = self.client.post(f"{PLAN_URL}/proposals/items", headers=self.alice,
                                    json=malformed)
        self.assertEqual(400, response.status_code, response.text)
        self.assertEqual(initial, self.effects())
        query = self.client.post(f"{PLAN_URL}/proposals/items?source=calendar",
                                 headers=self.alice,
                                 json={"type": "add_item", "expected_revision": 0,
                                       "item": item_payload("query")})
        self.assertEqual(400, query.status_code, query.text)
        self.assertEqual(initial, self.effects())

        first = self.propose(item=item_payload("first", "2026-12-12T14:00:00Z"))
        stale = self.propose(item=item_payload("stale", "2026-12-12T16:00:00Z"))
        self.assertEqual(201, first.status_code, first.text)
        self.assertEqual(201, stale.status_code, stale.text)
        self.assertEqual(200, self.apply(first.json()["proposal_id"], "apply-first").status_code)
        after_first = self.effects()
        stale_apply = self.apply(stale.json()["proposal_id"], "apply-stale")
        self.assertEqual(409, stale_apply.status_code, stale_apply.text)
        self.assertEqual(after_first, self.effects())

    def test_key_reuse_for_another_proposal_fails_and_foreign_owner_is_isolated(self):
        self.create_plan()
        self.create_plan(plan_id="other-plan", headers=self.bob)
        owner_before = self.effects()
        foreign = self.propose(headers=self.bob)
        self.assertEqual(404, foreign.status_code, foreign.text)
        self.assertEqual(owner_before, self.effects())
        second = self.propose(item=item_payload("another", "2026-12-12T16:00:00Z"))
        self.assertEqual(201, second.status_code, second.text)
        first = self.propose(item=item_payload("first", "2026-12-12T14:00:00Z"))
        self.assertEqual(201, first.status_code, first.text)
        self.assertEqual(200, self.apply(first.json()["proposal_id"], "shared-key").status_code)
        conflict = self.apply(second.json()["proposal_id"], "shared-key")
        self.assertEqual(409, conflict.status_code, conflict.text)
        self.assertEqual(404, self.read_plan(headers=self.bob).status_code)

    def test_add_undo_fails_closed_if_created_item_has_a_dependent(self):
        self.create_plan()
        preview = self.propose().json()
        self.assertEqual(200, self.apply(preview["proposal_id"], "add").status_code)
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("""INSERT INTO lp_items
                (user_id, plan_id, item_id, title, kind, start_at, end_at,
                 linked_to, fixed) VALUES (%s, %s, 'child', 'Prep', 'prep',
                 '2026-12-12T13:00:00Z', '2026-12-12T13:30:00Z', 'added', false)""",
                (self.owner_id, PLAN_ID))
        before = self.effects()
        undo = self.client.post(f"{PLAN_URL}/undo", headers=self.alice, json={})
        self.assertEqual(409, undo.status_code, undo.text)
        self.assertEqual(before, self.effects())

    def test_add_undo_fails_closed_if_created_item_was_modified(self):
        self.create_plan()
        preview = self.propose().json()
        self.assertEqual(200, self.apply(preview["proposal_id"], "add").status_code)
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("UPDATE lp_items SET title = 'Changed elsewhere' "
                               "WHERE user_id = %s AND plan_id = %s AND item_id = 'added'",
                               (self.owner_id, PLAN_ID))
        before = self.effects()
        undo = self.client.post(f"{PLAN_URL}/undo", headers=self.alice, json={})
        self.assertEqual(409, undo.status_code, undo.text)
        self.assertEqual(before, self.effects())

    def test_add_undo_fails_closed_if_created_item_is_missing(self):
        self.create_plan()
        preview = self.propose().json()
        self.assertEqual(200, self.apply(preview["proposal_id"], "add").status_code)
        with self.psycopg.connect(self.dsn) as connection:
            connection.execute("DELETE FROM lp_items "
                               "WHERE user_id = %s AND plan_id = %s AND item_id = 'added'",
                               (self.owner_id, PLAN_ID))
        before = self.effects()
        undo = self.client.post(f"{PLAN_URL}/undo", headers=self.alice, json={})
        self.assertEqual(409, undo.status_code, undo.text)
        self.assertEqual(before, self.effects())

    def test_item_add_history_constraint_rejects_malformed_one_sided_changes(self):
        self.create_plan()
        with self.assertRaises(self.psycopg.errors.CheckViolation):
            with self.psycopg.connect(self.dsn) as connection:
                connection.execute("""INSERT INTO lp_proposals
                    (user_id, plan_id, proposal_id, base_revision, changes, explanation,
                     proposal_type) VALUES (%s, %s, %s, 0, %s, 'bad', 'item_add')""",
                    (self.owner_id, PLAN_ID, "broken", self.psycopg.types.json.Jsonb(
                        [{"before": None, "after": None}])))


if __name__ == "__main__":
    unittest.main()
