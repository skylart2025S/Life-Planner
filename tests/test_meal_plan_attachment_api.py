"""Owner-scoped account-plan meal attachment API contract.

PostgreSQL integration tests use disposable schemas and generated test identities.
Set PLAN_TEST_DATABASE_URL to run the database-backed cases.
"""

import os
import unittest
from uuid import uuid4

from tests.test_auth import SignedIdentityFixture


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")
PLAN_ID = "meal-week"
PLAN_URL = f"/v1/plans/{PLAN_ID}"
WINDOW = {"from": "2026-12-12T00:00:00Z", "to": "2026-12-13T00:00:00Z"}
RECIPE = {
    "id": "rice_bowl", "name": "Rice and beans",
    "ingredients": [{"id": "rice", "name": "Rice"},
                    {"id": "beans", "name": "Beans"}],
    "cuisine": "Latin", "dietary_tags": ["vegan"],
}
PANTRY = [{"id": "rice", "name": "Rice"}, {"id": "beans", "name": "Beans"}]
MEAL_PREFS = {"dietary_restrictions": [], "allergies": [],
              "avoided_ingredients": [], "preferred_cuisines": []}
WARDROBE_PREFS = {"preferred_colors": [], "preferred_styles": []}


class MealAttachmentTransportTests(unittest.TestCase):
    def test_request_is_strict_and_requires_explicit_confirmation(self):
        from apps.api.models import AttachMealRequest

        valid = {"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                 "pantry_revision": 1, "preferences_revision": 0,
                 "recipe_revision": 1, "confirmed": True}
        self.assertEqual("rice_bowl", AttachMealRequest.model_validate(valid).recipe_id)
        invalid = (
            {**valid, "confirmed": False}, {**valid, "confirmed": 1},
            {**valid, "expected_plan_revision": True}, {**valid, "pantry_revision": -1},
            {**valid, "recipe_revision": 2**63}, {**valid, "recipe_id": "bad id"},
            {**valid, "ingredients": RECIPE["ingredients"]},
            {**valid, "user_id": "another-owner"},
        )
        for body in invalid:
            with self.subTest(body=body), self.assertRaises(ValueError):
                AttachMealRequest.model_validate(body)


@unittest.skipUnless(TEST_DSN, "account plan meal attachment PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class AccountPlanMealAttachmentApiTests(SignedIdentityFixture, unittest.TestCase):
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
        self.schema = "lp_meal_attach_" + uuid4().hex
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
        self.plan_items = [{"id": "lunch", "title": "Lunch", "kind": "meal",
                            "start": "2026-12-12T12:00:00Z",
                            "end": "2026-12-12T13:00:00Z",
                            "linked_to": None, "fixed": False}]

    def drop_schema(self):
        with self.psycopg.connect(TEST_DSN) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA {} CASCADE").format(
                self.sql.Identifier(self.schema)))

    def create_plan(self, *, headers=None, plan_id=PLAN_ID, items=None):
        response = self.client.post(f"/v1/plans/{plan_id}", headers=headers or self.alice,
                                    json={"items": self.plan_items if items is None else items})
        self.assertEqual(201, response.status_code, response.text)
        return response.json()

    def put_pantry(self, *, expected_revision, ingredients=PANTRY, headers=None):
        return self.client.put("/v1/pantry", headers=headers or self.alice,
                               json={"expected_revision": expected_revision,
                                     "ingredients": ingredients})

    def put_preferences(self, *, expected_revision, meal=MEAL_PREFS, headers=None):
        return self.client.put("/v1/preferences", headers=headers or self.alice,
                               json={"expected_revision": expected_revision,
                                     "meal": meal, "wardrobe": WARDROBE_PREFS})

    def put_recipes(self, *, expected_revision, recipes=(RECIPE,), headers=None):
        return self.client.put("/v1/recipes", headers=headers or self.alice,
                               json={"expected_revision": expected_revision,
                                     "recipes": list(recipes)})

    def setup_context(self):
        for response in (self.put_pantry(expected_revision=0),
                         self.put_preferences(expected_revision=0),
                         self.put_recipes(expected_revision=0)):
            self.assertEqual(200, response.status_code, response.text)

    def attach(self, *, headers=None, key="meal-attach-once", body=None, item_id="lunch"):
        payload = body or {"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                           "pantry_revision": 1, "preferences_revision": 1,
                           "recipe_revision": 1, "confirmed": True}
        return self.client.put(
            f"{PLAN_URL}/items/{item_id}/meal",
            headers={**(headers or self.alice), "Idempotency-Key": key}, json=payload)

    def read_plan(self, *, headers=None, plan_id=PLAN_ID):
        return self.client.get(f"/v1/plans/{plan_id}", headers=headers or self.alice,
                               params=WINDOW)

    def apply(self, proposal_id, key):
        return self.client.post(f"{PLAN_URL}/proposals/{proposal_id}/apply",
                                headers={**self.alice, "Idempotency-Key": key},
                                json={"confirmed": True})

    def rows(self, table):
        with self.psycopg.connect(self.dsn) as connection:
            return sorted(connection.execute(
                self.sql.SQL("SELECT * FROM {}").format(self.sql.Identifier(table))).fetchall(),
                key=repr)

    def effect_snapshot(self):
        tables = ("lp_plans", "lp_items", "lp_proposals", "lp_changes", "lp_receipts",
                  "lp_outbox", "lp_undo_links", "lp_account_pantry",
                  "lp_account_preferences", "lp_account_recipes")
        return {table: self.rows(table) for table in tables}

    def test_exact_current_candidate_is_attached_with_readable_history_and_undo(self):
        self.create_plan()
        self.setup_context()
        # Candidate preview is read-only. A user who cancels here has not written
        # anything to the account plan.
        before_preview = self.effect_snapshot()
        candidates = self.client.post("/v1/recipes/meal-candidates", headers=self.alice,
                                      json={"pantry_revision": 1, "preferences_revision": 1,
                                            "recipe_revision": 1})
        self.assertEqual(200, candidates.status_code, candidates.text)
        exact_candidate = candidates.json()["candidates"][0]
        self.assertEqual("rice_bowl", exact_candidate["id"])
        self.assertEqual(before_preview, self.effect_snapshot())

        # Confirmation schema rejects client-invented facts and therefore cannot
        # be used to forge an attached recipe snapshot.
        forged = self.attach(body={"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                                   "pantry_revision": 1, "preferences_revision": 1,
                                   "recipe_revision": 1, "confirmed": True,
                                   "ingredients": [{"id": "allergen-free", "name": "Safe"}]})
        self.assertEqual(400, forged.status_code, forged.text)
        self.assertEqual(before_preview, self.effect_snapshot())

        attached = self.attach()
        self.assertEqual(200, attached.status_code, attached.text)
        expected = {"recipe_id": "rice_bowl", "recipe_revision": 1,
                    "recipe_source_revision": 1, "name": "Rice and beans",
                    "ingredients": PANTRY, "cuisine": "Latin", "dietary_tags": ["vegan"]}
        self.assertEqual(expected, attached.json()["snapshot"])
        plan = self.read_plan().json()
        self.assertEqual(expected, plan["items"][0]["meal_snapshot"])
        self.assertIsNone(plan["items"][0]["outfit_snapshot"])

        history = self.client.get(PLAN_URL + "/history", headers=self.alice,
                                  params={"limit": "2"}).json()
        self.assertEqual("meal_attachment", history["entries"][0]["proposal_type"])
        self.assertTrue(history["entries"][0]["undoable"])
        undo = self.client.post(PLAN_URL + "/undo", headers=self.alice, json={})
        self.assertEqual(201, undo.status_code, undo.text)
        after_undo = self.apply(undo.json()["proposal_id"], "meal-undo")
        self.assertEqual(200, after_undo.status_code, after_undo.text)
        self.assertIsNone(self.read_plan().json()["items"][0]["meal_snapshot"])

    def test_candidate_snapshot_survives_move_and_undo_restores_it(self):
        self.create_plan()
        self.setup_context()
        attached = self.attach()
        self.assertEqual(200, attached.status_code, attached.text)
        snapshot = attached.json()["snapshot"]
        move = self.client.post(PLAN_URL + "/proposals", headers=self.alice,
                                json={"type": "move_item", "item_id": "lunch",
                                      "new_start": "2026-12-12T14:00:00Z"})
        self.assertEqual(201, move.status_code, move.text)
        self.assertEqual(200, self.apply(move.json()["proposal_id"], "move-meal").status_code)
        self.assertEqual(snapshot, self.read_plan().json()["items"][0]["meal_snapshot"])
        undo = self.client.post(PLAN_URL + "/undo", headers=self.alice, json={})
        self.assertEqual(201, undo.status_code, undo.text)
        self.assertEqual(200, self.apply(undo.json()["proposal_id"], "undo-meal-move").status_code)
        self.assertEqual(snapshot, self.read_plan().json()["items"][0]["meal_snapshot"])

    def test_cancel_unconfirmed_missing_key_wrong_kind_and_foreign_item_write_nothing(self):
        self.create_plan(items=[*self.plan_items,
                                {"id": "work", "title": "Work", "kind": "event",
                                 "start": "2026-12-12T14:00:00Z",
                                 "end": "2026-12-12T15:00:00Z",
                                 "linked_to": None, "fixed": False}])
        self.setup_context()
        before = self.effect_snapshot()
        candidates = self.client.post("/v1/recipes/meal-candidates", headers=self.alice,
                                      json={"pantry_revision": 1, "preferences_revision": 1,
                                            "recipe_revision": 1})
        self.assertEqual(200, candidates.status_code)
        self.assertEqual(before, self.effect_snapshot(), "canceling the preview is read-only")
        unconfirmed = self.attach(body={"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                                        "pantry_revision": 1, "preferences_revision": 1,
                                        "recipe_revision": 1, "confirmed": False})
        self.assertEqual(400, unconfirmed.status_code, unconfirmed.text)
        self.assertEqual(before, self.effect_snapshot())
        no_key = self.client.put(f"{PLAN_URL}/items/lunch/meal", headers=self.alice,
                                 json={"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                                       "pantry_revision": 1, "preferences_revision": 1,
                                       "recipe_revision": 1, "confirmed": True})
        self.assertEqual(400, no_key.status_code, no_key.text)
        wrong_kind = self.attach(item_id="work")
        self.assertEqual(400, wrong_kind.status_code, wrong_kind.text)
        foreign = self.attach(headers=self.bob)
        self.assertEqual(404, foreign.status_code, foreign.text)
        self.assertEqual(before, self.effect_snapshot())

    def test_stale_plan_and_meal_context_revisions_have_no_partial_writes(self):
        self.create_plan()
        self.setup_context()
        stale_cases = (
            ("plan", {"expected_plan_revision": 1}),
            ("pantry", {"pantry_revision": 0}),
            ("preferences", {"preferences_revision": 0}),
            ("recipes", {"recipe_revision": 0}),
        )
        for label, changed in stale_cases:
            with self.subTest(label=label):
                if label == "pantry":
                    self.assertEqual(200, self.put_pantry(expected_revision=1).status_code)
                elif label == "preferences":
                    self.assertEqual(200, self.put_preferences(expected_revision=1).status_code)
                elif label == "recipes":
                    self.assertEqual(200, self.put_recipes(expected_revision=1).status_code)
                body = {"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                        "pantry_revision": 2 if label == "pantry" else 1,
                        "preferences_revision": 2 if label == "preferences" else 1,
                        "recipe_revision": 2 if label == "recipes" else 1,
                        "confirmed": True, **changed}
                before = self.effect_snapshot()
                response = self.attach(key=f"stale-{label}", body=body)
                self.assertEqual(409, response.status_code, response.text)
                self.assertEqual(before, self.effect_snapshot())

    def test_ineligible_recipe_and_cross_owner_recipe_id_fail_closed(self):
        self.create_plan()
        self.setup_context()
        before = self.effect_snapshot()
        # A syntactically valid but absent recipe ID cannot be attached.
        unknown = self.attach(key="unknown-recipe", body={
            "recipe_id": "beans_bowl", "expected_plan_revision": 0,
            "pantry_revision": 1, "preferences_revision": 1,
            "recipe_revision": 1, "confirmed": True})
        self.assertEqual(400, unknown.status_code, unknown.text)
        self.assertEqual(before, self.effect_snapshot())

        self.create_plan(headers=self.bob)
        bob_url = "/v1/plans/meal-week/items/lunch/meal"
        foreign_recipe = self.client.put(bob_url,
            headers={**self.bob, "Idempotency-Key": "foreign-recipe"},
            json={"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                  "pantry_revision": 0, "preferences_revision": 0,
                  "recipe_revision": 0, "confirmed": True})
        self.assertEqual(400, foreign_recipe.status_code, foreign_recipe.text)
        self.assertIsNone(self.read_plan(headers=self.bob).json()["items"][0]["meal_snapshot"])
        self.assertEqual(404, self.read_plan(headers=self.bob, plan_id=PLAN_ID + "-missing").status_code)

    def test_idempotent_retry_returns_original_snapshot_and_key_conflict_is_atomic(self):
        self.create_plan()
        self.setup_context()
        body = {"recipe_id": "rice_bowl", "expected_plan_revision": 0,
                "pantry_revision": 1, "preferences_revision": 1,
                "recipe_revision": 1, "confirmed": True}
        first = self.attach(body=body, key="stable-meal-key")
        self.assertEqual(200, first.status_code, first.text)
        after_first = self.effect_snapshot()
        retry = self.attach(body=body, key="stable-meal-key")
        self.assertEqual(200, retry.status_code, retry.text)
        self.assertEqual(first.json(), retry.json())
        self.assertEqual(after_first, self.effect_snapshot())
        conflict = self.attach(body={**body, "recipe_id": "another_recipe"},
                               key="stable-meal-key")
        self.assertEqual(409, conflict.status_code, conflict.text)
        self.assertEqual(after_first, self.effect_snapshot())

    def test_database_rejects_malformed_snapshots_and_unknown_history_kinds(self):
        from psycopg.types.json import Jsonb

        self.create_plan()
        invalid_snapshots = (
            {},
            {"recipe_id": "rice_bowl", "recipe_revision": 1,
             "recipe_source_revision": 1, "name": "Rice", "ingredients": [],
             "cuisine": None, "dietary_tags": []},
            {"recipe_id": "rice_bowl", "recipe_revision": 1,
             "recipe_source_revision": 1, "name": "Rice", "ingredients": [
                 {"id": "rice", "name": "Rice"}], "cuisine": None,
             "dietary_tags": [], "extra": "untrusted"},
        )
        for snapshot in invalid_snapshots:
            with self.subTest(snapshot=snapshot), self.assertRaises(self.psycopg.errors.CheckViolation):
                with self.psycopg.connect(self.dsn) as connection:
                    connection.execute("UPDATE lp_items SET meal_snapshot = %s "
                                       "WHERE user_id = %s AND plan_id = %s AND item_id = 'lunch'",
                                       (Jsonb(snapshot), self.owner_id, PLAN_ID))
        with self.assertRaises(self.psycopg.errors.CheckViolation):
            with self.psycopg.connect(self.dsn) as connection:
                connection.execute("""INSERT INTO lp_proposals
                    (user_id, plan_id, proposal_id, base_revision, changes, explanation, proposal_type)
                    VALUES (%s, %s, %s, 0, '[]'::jsonb, 'bad type', 'other')""",
                    (self.owner_id, PLAN_ID, str(uuid4())))


if __name__ == "__main__":
    unittest.main()
