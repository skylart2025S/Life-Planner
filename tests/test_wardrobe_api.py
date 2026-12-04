"""Owned wardrobe route/schema tests and optional isolated PostgreSQL contracts."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
from threading import Barrier
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from test_auth import ISSUER, SignedIdentityFixture


GARMENTS = [
    {"id": "tee", "name": "Cotton tee", "category": "top", "color": "cream",
     "occasion": "casual", "available": True},
    {"id": "pants", "name": "Trousers", "category": "bottom", "color": "camel",
     "occasion": "any", "available": True},
    {"id": "sneakers", "name": "Sneakers", "category": "shoes", "color": "white",
     "occasion": "casual", "available": True},
]
OUTFITS = [
    {"id": "look-z", "name": "Weekend", "items": {
        "top": "tee", "bottom": "pants", "shoes": "sneakers"}},
    {"id": "look-a", "name": "Workday", "items": {
        "top": "tee", "bottom": "pants", "shoes": "sneakers"}},
]


class LocalASGIClient:
    """Exercise ASGI endpoints without relying on sandbox worker threads."""

    def __init__(self, app):
        self.app = app

    async def _request(self, method, path, **kwargs):
        async def run_inline(function, *args, **options):
            return function(*args, **options)
        with patch("anyio.to_thread.run_sync", new=run_inline):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                         base_url="http://testserver") as client:
                return await client.request(method, path, **kwargs)

    def request(self, method, path, **kwargs):
        return asyncio.run(self._request(method, path, **kwargs))

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def put(self, path, **kwargs):
        return self.request("PUT", path, **kwargs)


class WardrobeModelTests(unittest.TestCase):
    def test_schema_matches_v1_domain_and_rejects_extra_owner_fields(self):
        from apps.api.models import WardrobePutRequest
        request = WardrobePutRequest.model_validate({"expected_revision": 0,
                                                      "garments": GARMENTS,
                                                      "outfits": OUTFITS})
        self.assertEqual("top", request.garments[0].category)
        self.assertEqual("sneakers", request.outfits[0].items["shoes"])
        for payload in (
            {"expected_revision": 0, "garments": [dict(GARMENTS[0], owner_id="bob")], "outfits": []},
            {"expected_revision": 0, "user_id": "bob", "garments": [], "outfits": []},
            {"expected_revision": 0, "garments": [dict(GARMENTS[0], category="accessory")], "outfits": []},
            {"expected_revision": 0, "garments": GARMENTS,
             "outfits": [{"id": "bad", "name": "Incomplete", "items": {"top": "tee", "shoes": "sneakers"}}]},
            {"expected_revision": 0, "garments": GARMENTS,
             "outfits": [{"id": "bad", "name": "Wrong ref", "items": {
                 "top": "pants", "bottom": "tee", "shoes": "sneakers"}}]},
            {"expected_revision": 0, "garments": GARMENTS,
             "outfits": [{"id": "bad", "name": "Duplicate ref", "items": {
                 "top": "tee", "bottom": "tee", "shoes": "sneakers"}}]},
            {"expected_revision": 0, "garments": [*GARMENTS, GARMENTS[0]], "outfits": []},
            {"expected_revision": 0, "garments": [dict(GARMENTS[0], available=False), *GARMENTS[1:]],
             "outfits": OUTFITS},
            {"expected_revision": True, "garments": [], "outfits": []},
            {"expected_revision": 0, "garments": [{**GARMENTS[0], "id": "a_underscore"}], "outfits": []},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                WardrobePutRequest.model_validate(payload)

    def test_outfit_completeness_accepts_one_piece_and_optional_layer(self):
        from apps.api.models import WardrobePutRequest
        garments = [dict(GARMENTS[2]),
                    {"id": "dress", "name": "Dress", "category": "one-piece", "color": "blue",
                     "occasion": "work", "available": True},
                    {"id": "coat", "name": "Coat", "category": "layer", "color": "tan",
                     "occasion": "any", "available": True}]
        data = WardrobePutRequest.model_validate({"expected_revision": 0, "garments": garments,
            "outfits": [{"id": "one", "name": "One piece", "items": {
                "onePiece": "dress", "shoes": "sneakers", "layer": "coat"}}]})
        self.assertEqual("dress", data.outfits[0].items["onePiece"])


class WardrobeRouteTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        self.owner = __import__("apps.api.auth", fromlist=["derive_owner"]).derive_owner(ISSUER, "alice")
        self.app = create_app(self.settings())
        self.client = LocalASGIClient(self.app)
        self.headers = {"Authorization": "Bearer " + self.token()}
        from life_planner.storage import WardrobeSnapshot
        self.empty = WardrobeSnapshot(0, (), ())
        self.read = self.enterContext(patch.object(self.app.state.planner, "read_wardrobe",
                                                   return_value=self.empty))
        self.put = self.enterContext(patch.object(
            self.app.state.planner, "put_wardrobe",
            return_value=WardrobeSnapshot(1, tuple(GARMENTS), tuple(OUTFITS))))

    def test_get_and_put_are_scoped_to_verified_owner(self):
        get = self.client.get("/v1/wardrobe", headers={**self.headers, "X-User-ID": "bob"})
        self.assertEqual(200, get.status_code, get.text)
        self.assertEqual({"version": 1, "revision": 0, "garments": [], "outfits": []}, get.json())
        self.read.assert_called_once_with(self.owner)
        put = self.client.put("/v1/wardrobe", headers=self.headers,
                              json={"expected_revision": 0, "garments": GARMENTS, "outfits": OUTFITS})
        self.assertEqual(200, put.status_code, put.text)
        self.assertEqual(1, put.json()["revision"])
        args = self.put.call_args.args
        self.assertEqual(self.owner, args[0])
        self.assertEqual(0, args[1])
        self.assertEqual(GARMENTS, args[2])

    def test_missing_or_invalid_auth_never_reads_or_writes_wardrobe(self):
        for headers in ({}, {"Authorization": "Bearer invalid"}):
            self.assertEqual(401, self.client.get("/v1/wardrobe", headers=headers).status_code)
            self.assertEqual(401, self.client.put("/v1/wardrobe", headers=headers,
                             json={"expected_revision": 0, "garments": [], "outfits": []}).status_code)
        self.read.assert_not_called()
        self.put.assert_not_called()

    def test_bad_records_and_unknown_query_fields_fail_before_storage(self):
        bad = {"expected_revision": 0, "garments": GARMENTS, "outfits": [
            {"id": "partial", "name": "Partial", "items": {"top": "tee", "shoes": "sneakers"}}]}
        response = self.client.put("/v1/wardrobe", headers=self.headers, json=bad)
        self.assertEqual(400, response.status_code)
        self.assertEqual("invalid_request", response.json()["error"]["code"])
        self.assertEqual(400, self.client.get("/v1/wardrobe?owner=bob", headers=self.headers).status_code)
        self.assertEqual(400, self.client.put("/v1/wardrobe?owner=bob", headers=self.headers,
                         json={"expected_revision": 0, "garments": [], "outfits": []}).status_code)
        self.put.assert_not_called()

    def test_put_requires_json_and_rejects_duplicate_json_keys(self):
        missing_type = self.client.put(
            "/v1/wardrobe", headers=self.headers,
            content='{"expected_revision":0,"garments":[],"outfits":[]}')
        self.assertEqual(415, missing_type.status_code, missing_type.text)
        wrong_type = self.client.put(
            "/v1/wardrobe", headers={**self.headers, "Content-Type": "text/plain"},
            content='{"expected_revision":0,"garments":[],"outfits":[]}')
        self.assertEqual(415, wrong_type.status_code, wrong_type.text)
        duplicate = self.client.put(
            "/v1/wardrobe", headers={**self.headers, "Content-Type": "application/json"},
            content='{"expected_revision":0,"expected_revision":1,"garments":[],"outfits":[]}')
        self.assertEqual(400, duplicate.status_code, duplicate.text)
        self.assertEqual("invalid_request", duplicate.json()["error"]["code"])
        self.put.assert_not_called()

    def test_stale_revision_is_a_conflict(self):
        from life_planner.storage import StaleWardrobeError
        self.put.side_effect = StaleWardrobeError("private stale details")
        response = self.client.put("/v1/wardrobe", headers=self.headers,
                                   json={"expected_revision": 0, "garments": GARMENTS,
                                         "outfits": OUTFITS})
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("wardrobe_conflict", response.json()["error"]["code"])
        self.assertNotIn("private", response.text.lower())


TEST_DSN = os.environ.get("PLAN_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "PostgreSQL integration: set PLAN_TEST_DATABASE_URL")
class WardrobePostgresTests(unittest.TestCase):
    def setUp(self):
        from life_planner.storage import PostgresPlanner, migrate
        self.schema = "lp_wardrobe_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.addCleanup(self.drop_schema)
        options = conninfo_to_dict(TEST_DSN).get("options", "")
        self.dsn = make_conninfo(TEST_DSN, options=options +
                                 f" -c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000")
        migrate(self.dsn)
        self.planner = PostgresPlanner(self.dsn)

    def drop_schema(self):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.schema)))

    def test_owner_isolation_and_revision_checked_atomic_replace(self):
        first = self.planner.put_wardrobe("alice", 0, GARMENTS, OUTFITS)
        self.assertEqual(1, first.revision)
        self.assertEqual([item["id"] for item in GARMENTS],
                         [item["id"] for item in first.garments])
        self.assertEqual([item["id"] for item in OUTFITS],
                         [item["id"] for item in first.outfits])
        self.planner.put_wardrobe("bob", 0, GARMENTS, OUTFITS)
        from life_planner.storage import StaleWardrobeError
        with self.assertRaises(StaleWardrobeError):
            self.planner.put_wardrobe("alice", 0, [], [])
        self.assertEqual(first, self.planner.read_wardrobe("alice"))
        # Reads use fresh connections, so this also guards against losing order
        # after the original write transaction has ended.
        self.assertEqual(first, self.planner.read_wardrobe("bob"))
        second = self.planner.put_wardrobe("alice", 1, [GARMENTS[0]], [])
        self.assertEqual(2, second.revision)
        self.assertEqual(1, self.planner.read_wardrobe("bob").revision)

    def test_invalid_foreign_reference_rolls_back_revision_and_rows(self):
        from life_planner.storage import WardrobeSnapshot
        before = self.planner.put_wardrobe("alice", 0, GARMENTS, OUTFITS)
        invalid_outfit = [{"id": "bad", "name": "Bad ref", "items": {
            "top": "tee", "bottom": "pants", "shoes": "not-owned"}}]
        with self.assertRaises(psycopg.errors.ForeignKeyViolation):
            self.planner.put_wardrobe("alice", 1, GARMENTS, invalid_outfit)
        self.assertEqual(before, self.planner.read_wardrobe("alice"))
        self.assertEqual(WardrobeSnapshot(0, (), ()), self.planner.read_wardrobe("bob"))

    def test_same_expected_revision_allows_only_one_concurrent_replace(self):
        from life_planner.storage import StaleWardrobeError
        barrier = Barrier(2)
        def save(name):
            barrier.wait(timeout=10)
            try:
                return self.planner.put_wardrobe("race-owner", 0,
                    [dict(GARMENTS[0], name=name)], []).revision
            except StaleWardrobeError:
                return "stale"
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, ("first", "second")))
        self.assertEqual(1, results.count(1), results)
        self.assertEqual(1, results.count("stale"), results)
        self.assertEqual(1, self.planner.read_wardrobe("race-owner").revision)


if __name__ == "__main__":
    unittest.main()
