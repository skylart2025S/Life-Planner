"""Transport bounds without database or external services."""

import asyncio
import json
import os
from threading import BoundedSemaphore
import unittest
from dataclasses import replace
from unittest.mock import patch

from fastapi.testclient import TestClient
import httpx
import psycopg

from test_auth import ISSUER, SignedIdentityFixture
from life_planner.demo import example_plan
from life_planner.storage import PlanPage, PlanSnapshot, PlanSummary, PostgresPlanner

from apps.api.middleware import RequestBoundsMiddleware
from apps.api.models import (AttachOutfitRequest, ChatIntentRequest, ChatIntentResponse,
                             parse_time)
from pydantic import TypeAdapter


class LocalASGIClient:
    """Small local HTTP client; adapts AnyIO's unavailable worker threads inline."""

    def __init__(self, app):
        self.app = app

    async def _request(self, method, url, **kwargs):
        # This sandbox's AnyIO worker threads hang even for a trivial callback.
        # Run Starlette's sync-dependency/storage wrappers inline here so route
        # behavior and RequestBoundsMiddleware can still be tested end-to-end.
        # CI exercises the real thread-pool behavior with the regular TestClient.
        async def run_inline(function, *args, **kwargs):
            return function(*args, **kwargs)

        with patch("anyio.to_thread.run_sync", new=run_inline):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                         base_url="http://testserver") as client:
                return await client.request(method, url, **kwargs)

    def post(self, url, **kwargs):
        return asyncio.run(self._request("POST", url, **kwargs))


class PlanDiscoveryBoundsTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        self.app = create_app(self.settings())
        self.client = self.enterContext(TestClient(self.app, raise_server_exceptions=False))
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.storage = self.enterContext(patch.object(self.app.state.planner, "list_plans",
                                                      return_value=PlanPage((), None)))

    def test_canonical_query_bounds_and_unknown_or_duplicate_fields(self):
        cases = [[("limit", value)] for value in
                 ("", "0", "101", "01", "1.0", "1e1", "+1", "-1", " 1", "1 ", "true", "١", "1\n")]
        cases += [[("after", value)] for value in ("", "x" * 129, "a/b", "a b", "é", "a\n")]
        cases += [[("limit", "1"), ("limit", "2")], [("after", "a"), ("after", "a")],
                  [("user_id", "bob")], [("owner", "bob")], [("offset", "2")], [("extra", "private")]]
        for params in cases:
            with self.subTest(params=params):
                response = self.client.get("/v1/plans", headers=self.headers, params=params)
                self.assertEqual(400, response.status_code, response.text)
                self.assertEqual("invalid_request", response.json()["error"]["code"])
                self.assertEqual("no-store", response.headers.get("cache-control"))
                self.assertNotIn("private", response.text)
        self.storage.assert_not_called()

    def test_defaults_and_valid_query_use_verified_owner(self):
        from apps.api.auth import derive_owner
        from test_auth import ISSUER
        owner = derive_owner(ISSUER, "alice")
        response = self.client.get("/v1/plans", headers=self.headers)
        self.assertEqual(200, response.status_code)
        self.storage.assert_called_once_with(owner, limit=20, after=None)
        for limit in ("1", "100"):
            self.storage.reset_mock()
            response = self.client.get("/v1/plans", headers={**self.headers, "X-User-ID": "bob"},
                                       params={"limit": limit, "after": "A_1-"})
            self.assertEqual(200, response.status_code)
            self.storage.assert_called_once_with(owner, limit=int(limit), after="A_1-")

    def test_authentication_required_before_discovery(self):
        for headers in ({}, {"Authorization": "Bearer not-a-token"},
                        {"Authorization": "Bearer " + self.token(key=self.wrong_key)},
                        [("Authorization", self.headers["Authorization"])] * 2):
            response = self.client.get("/v1/plans", headers=headers)
            self.assertEqual(401, response.status_code)
            self.assertEqual("Bearer", response.headers["www-authenticate"])
            self.assertEqual("no-store", response.headers["cache-control"])
        self.storage.assert_not_called()

    def test_discovery_errors_are_sanitized_and_not_cached(self):
        for error, expected in ((psycopg.OperationalError("PRIVATE DATABASE URI"), 503),
                                (ValueError("PRIVATE ROW VALUE"), 500)):
            self.storage.side_effect = error
            response = self.client.get("/v1/plans", headers=self.headers)
            self.assertEqual(expected, response.status_code, response.text)
            self.assertNotIn("PRIVATE", response.text)
            self.assertEqual("no-store", response.headers["cache-control"])
            self.assertEqual({"error"}, set(response.json()))

    def test_public_schema_exposes_only_summary_fields_and_authenticated_operation(self):
        schema = self.client.get("/openapi.json").json()
        operation = schema["paths"]["/v1/plans"]["get"]
        self.assertEqual([{"HTTPBearer": []}], operation["security"])
        self.assertEqual({"limit", "after"}, {param["name"] for param in operation["parameters"]})
        self.assertNotIn("422", operation["responses"])
        models = schema["components"]["schemas"]
        self.assertEqual({"plans", "next_after"}, set(models["PlanListResponse"]["properties"]))
        self.assertEqual({"plan_id", "revision"}, set(models["PlanSummaryResponse"]["properties"]))
        self.storage.return_value = PlanPage((PlanSummary("a", 2),), None)
        response = self.client.get("/v1/plans", headers=self.headers)
        self.assertEqual({"plans": [{"plan_id": "a", "revision": 2}], "next_after": None}, response.json())

    def test_storage_internal_bounds_fail_before_database_access(self):
        planner = PostgresPlanner("unused")
        with patch.object(planner, "_connect") as connect:
            for limit in (True, False, 0, 101, 1.0, "20", None):
                with self.subTest(limit=limit), self.assertRaises(ValueError):
                    planner.list_plans("alice", limit=limit)
            for after in (True, 1, "", "x" * 129, "a/b", "a\n"):
                with self.subTest(after=after), self.assertRaises(ValueError):
                    planner.list_plans("alice", after=after)
            for owner in (None, "", " ", 1):
                with self.subTest(owner=owner), self.assertRaises(ValueError):
                    planner.list_plans(owner)
            connect.assert_not_called()


class OutfitAttachmentTransportTests(unittest.TestCase):
    def test_attachment_request_is_strict_and_bounded(self):
        valid = {"outfit_id": "work-look", "occasion": "work",
                 "expected_plan_revision": 0, "expected_wardrobe_revision": 3,
                 "confirmed": True}
        parsed = AttachOutfitRequest.model_validate(valid)
        self.assertEqual("work-look", parsed.outfit_id)
        bad = (
            {**valid, "confirmed": 1},
            {**valid, "confirmed": False},
            {**valid, "expected_plan_revision": True},
            {**valid, "expected_wardrobe_revision": -1},
            {**valid, "expected_plan_revision": 2**63 - 1},
            {**valid, "outfit_id": "x" * 65},
            {**valid, "occasion": "formal"},
            {**valid, "user_id": "another-owner"},
            {**valid, "snapshot": {"outfit_id": "untrusted"}},
        )
        for value in bad:
            with self.subTest(value=value), self.assertRaises(ValueError):
                AttachOutfitRequest.model_validate(value)


class OutfitAttachmentRouteBoundsTests(SignedIdentityFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        self.owner = "verified-owner"
        self.app = create_app(self.settings())
        self.client = self.enterContext(TestClient(self.app, raise_server_exceptions=False))
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.body = {"outfit_id": "work-look", "occasion": "work",
                     "expected_plan_revision": 4, "expected_wardrobe_revision": 3,
                     "confirmed": True}

    def test_route_derives_owner_and_requires_confirmation_before_storage(self):
        from apps.api.auth import derive_owner
        self.owner = derive_owner(ISSUER, "alice")
        with patch.object(self.app.state.planner, "attach_outfit", return_value=None) as attach:
            for body in ({**self.body, "confirmed": False},
                         {**self.body, "user_id": "bob"}):
                response = self.client.put(
                    "/v1/plans/week/items/event/outfit", headers=self.headers,
                    json=body)
                self.assertEqual(400, response.status_code, response.text)
            attach.assert_not_called()

    def test_route_passes_verified_identity_and_rejects_unexpected_query(self):
        from apps.api.auth import derive_owner
        from life_planner.outfit_snapshot import OutfitSnapshot, OutfitSnapshotPiece
        from life_planner.storage import OutfitAttachmentResult
        self.owner = derive_owner(ISSUER, "alice")
        result = OutfitAttachmentResult(5, OutfitSnapshot(
            3, "work", "work-look", "Work Look", (
                OutfitSnapshotPiece("top", "shirt", "Shirt", "top", "blue"),
                OutfitSnapshotPiece("bottom", "pants", "Pants", "bottom", "black"),
                OutfitSnapshotPiece("shoes", "boots", "Boots", "shoes", "brown"),
            )))
        with patch.object(self.app.state.planner, "attach_outfit", return_value=result) as attach:
            response = self.client.put(
                "/v1/plans/week/items/event/outfit", headers={**self.headers,
                    "Idempotency-Key": "attach-once"}, json=self.body)
            self.assertEqual(200, response.status_code, response.text)
            self.assertEqual("work-look", response.json()["snapshot"]["outfit_id"])
            attach.assert_called_once_with(
                self.owner, "week", "event", "work-look", "work",
                expected_plan_revision=4, expected_wardrobe_revision=3,
                idempotency_key="attach-once", confirmed=True)
            bad_query = self.client.put(
                "/v1/plans/week/items/event/outfit?user_id=bob", headers=self.headers,
                json=self.body)
            self.assertEqual(400, bad_query.status_code, bad_query.text)
            self.assertEqual(1, attach.call_count)



class TimestampBoundsTests(unittest.TestCase):
    def test_unsupported_dates_and_offsets_fail_with_value_error(self):
        for value in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00",
                      "2026-11-25T18:00:00+24:00", "2026-11-25T18:00:00+00:60",
                      "2000-01-01T00:00:00+01:00", "2100-12-31T23:59:59-01:00"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_time(value)


class ChatIntentRequestBoundsTests(unittest.TestCase):
    def test_message_requires_bounded_nonempty_text_and_timezone_is_iana(self):
        valid = ChatIntentRequest.model_validate(
            {"message": "Move my gym session", "timezone": "America/New_York",
             "share_plan_with_ai": True})
        self.assertEqual("America/New_York", valid.timezone)
        continuation = {
            "plan_id": "week", "revision": 7,
            "original_request": "Move my workout to Friday",
            "question": "Which workout?", "answer": "Gym at 6 pm",
        }
        bound = ChatIntentRequest.model_validate(
            {"message": "Gym at 6 pm", "timezone": "UTC", "share_plan_with_ai": True,
             "continuation": continuation})
        self.assertEqual(7, bound.continuation.revision)
        for payload in (
                {"message": "", "timezone": "UTC", "share_plan_with_ai": True},
                {"message": " \t", "timezone": "UTC", "share_plan_with_ai": True},
                {"message": "x" * 4_001, "timezone": "UTC", "share_plan_with_ai": True},
                {"message": 1, "timezone": "UTC", "share_plan_with_ai": True},
                {"message": "x", "timezone": "Not/A_Timezone", "share_plan_with_ai": True},
                {"message": "x", "timezone": "", "share_plan_with_ai": True},
                {"message": "x", "timezone": "UTC", "share_plan_with_ai": True,
                 "owner_id": "another-user"},
                {"message": "x", "timezone": "UTC"},
                {"message": "x", "timezone": "UTC", "share_plan_with_ai": False},
                {"message": "x", "timezone": "UTC", "share_plan_with_ai": "true"},
                {"message": "other", "timezone": "UTC", "share_plan_with_ai": True,
                 "continuation": continuation},
                {"message": "Gym at 6 pm", "timezone": "UTC", "share_plan_with_ai": True,
                 "continuation": {**continuation, "revision": True}},
                {"message": "Gym at 6 pm", "timezone": "UTC", "share_plan_with_ai": True,
                 "continuation": {**continuation, "answer": "x" * 4_001}},
                {"message": "Gym at 6 pm", "timezone": "UTC", "share_plan_with_ai": True,
                 "continuation": {**continuation, "extra": "rejected"}},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                ChatIntentRequest.model_validate(payload)

    def test_chat_intent_responses_are_discriminated_and_bounded(self):
        adapter = TypeAdapter(ChatIntentResponse)
        item = {
            "id": "gym", "title": "Gym", "kind": "personal",
            "start": "2026-11-28T18:00:00Z", "end": "2026-11-28T19:00:00Z",
            "linked_to": None, "fixed": False,
        }
        proposal = {
            "type": "proposal", "plan_id": "week", "proposal_id": "p1",
            "base_revision": 4,
            "changes": [{"before": item, "after": {**item,
                          "start": "2026-11-28T19:00:00Z",
                          "end": "2026-11-28T20:00:00Z"}}],
            "explanation": "Moved the event.",
        }
        self.assertEqual("clarification", adapter.validate_python(
            {"type": "clarification", "question": "Which day?"}).type)
        self.assertEqual("unsupported", adapter.validate_python(
            {"type": "unsupported", "reason": "This action is not supported."}).type)
        self.assertEqual("proposal", adapter.validate_python(proposal).type)
        for payload in (
                {"type": "unknown", "reason": "No."},
                {"type": "clarification", "question": "x" * 501},
                {"type": "proposal", **{**proposal, "base_revision": -1}},
                {"type": "proposal", **{**proposal, "changes": proposal["changes"] * 501}},
                {"type": "proposal", **{**proposal, "explanation": "x" * 1_001}},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                adapter.validate_python(payload)


class OfflineChatIntentRouteTests(SignedIdentityFixture, unittest.TestCase):
    """HTTP behavior is exercised with an in-process fake; no provider network calls."""

    def setUp(self):
        super().setUp()
        from apps.api.app import create_app
        from apps.api.auth import derive_owner
        from life_planner.intent import Unsupported

        class FakeProvider:
            def __init__(self, answer):
                self.answer = answer
                self.requests = []

            async def complete(self, request):
                self.requests.append(request)
                if isinstance(self.answer, Exception):
                    raise self.answer
                return self.answer

            def __repr__(self):
                return "FakeProvider()"

        self.FakeProvider = FakeProvider
        self.owner = derive_owner(ISSUER, "alice")
        self.headers = {"Authorization": "Bearer " + self.token()}
        self.app = create_app(self.settings(ai_provider_enabled=True,
                                            openai_api_key="fake-secret-never-used",
                                            openai_model="test-model",
                                            ai_daily_request_limit_per_account=5,
                                            ai_short_window_request_limit_per_account=5,
                                            ai_short_window_seconds=60),
                              intent_provider=FakeProvider(
                                  '{"type":"move","item_id":"gym",'
                                  '"new_start":"2026-11-27T18:00:00-05:00"}'))
        self.client = LocalASGIClient(self.app)
        self.items = tuple(replace(item, user_id=self.owner)
                           for item in example_plan().read_items("demo-user"))
        self.snapshot = PlanSnapshot(7, self.items)
        self.admit = self.enterContext(patch.object(self.app.state.planner, "admit_ai_request",
                                                      return_value=True))
        self.read = self.enterContext(patch.object(self.app.state.planner, "read_plan",
                                                   return_value=self.snapshot))
        self.propose = self.enterContext(patch.object(
            self.app.state.planner, "propose_move", return_value=None))
        self.apply = self.enterContext(patch.object(self.app.state.planner, "apply"))
        self.url = "/v1/plans/week/chat-intents"
        self.body = {"message": "Move gym to Friday at 6 pm", "timezone": "America/New_York",
                     "share_plan_with_ai": True}

    def test_auth_required_before_plan_or_provider_access(self):
        for headers in ({}, {"Authorization": "Bearer not-a-token"}):
            response = self.client.post(self.url, headers=headers, json=self.body)
            self.assertEqual(401, response.status_code)
        self.read.assert_not_called()
        self.assertEqual([], self.app.state.intent_provider.requests)

    def test_default_disabled_provider_returns_503_without_read_or_call(self):
        from apps.api.app import create_app
        injected = self.FakeProvider('{"type":"clarification","question":"Should not run"}')
        disabled = create_app(self.settings(), intent_provider=injected)
        self.assertIsNone(disabled.state.intent_provider)
        client = LocalASGIClient(disabled)
        with patch.object(disabled.state.planner, "read_plan") as read:
            response = client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(503, response.status_code)
        self.assertEqual("ai_unavailable", response.json()["error"]["code"])
        self.assertNotIn("fake-secret", response.text)
        self.assertEqual("no-store", response.headers.get("cache-control"))
        read.assert_not_called()
        self.assertEqual([], injected.requests)

    def test_zero_default_quota_denies_before_plan_read_or_provider_call(self):
        from apps.api.app import create_app
        provider = self.FakeProvider('{"type":"clarification","question":"unused"}')
        app = create_app(self.settings(ai_provider_enabled=True, openai_api_key="fake",
                                       openai_model="test-model"), intent_provider=provider)
        client = LocalASGIClient(app)
        with patch.object(app.state.planner, "read_plan") as read:
            response = client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(429, response.status_code)
        self.assertEqual("ai_request_limit", response.json()["error"]["code"])
        self.assertEqual("no-store", response.headers["cache-control"])
        read.assert_not_called()
        self.assertEqual([], provider.requests)

    def test_exhausted_account_quota_does_not_read_plan_or_call_provider(self):
        self.admit.return_value = False
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(429, response.status_code)
        self.assertEqual("ai_request_limit", response.json()["error"]["code"])
        self.admit.assert_called_once_with(self.owner, 5, 5, 60)
        self.read.assert_not_called()
        self.assertEqual([], self.app.state.intent_provider.requests)

    def test_zero_burst_limit_denies_before_private_plan_read(self):
        from apps.api.app import create_app
        provider = self.FakeProvider('{"type":"clarification","question":"unused"}')
        app = create_app(self.settings(ai_provider_enabled=True, openai_api_key="fake",
                                       openai_model="test-model",
                                       ai_daily_request_limit_per_account=5,
                                       ai_short_window_request_limit_per_account=0),
                         intent_provider=provider)
        client = LocalASGIClient(app)
        with patch.object(app.state.planner, "read_plan") as read:
            response = client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(429, response.status_code)
        self.assertEqual("ai_request_limit", response.json()["error"]["code"])
        read.assert_not_called()
        self.assertEqual([], provider.requests)

    def test_missing_consent_and_bad_fields_fail_before_private_plan_read(self):
        cases = (
            {"message": self.body["message"], "timezone": self.body["timezone"]},
            {**self.body, "share_plan_with_ai": False},
            {**self.body, "share_plan_with_ai": "true"},
            {**self.body, "timezone": "Not/A_Timezone"},
            {**self.body, "owner_id": "bob"},
        )
        for body in cases:
            with self.subTest(body=body):
                response = self.client.post(self.url, headers=self.headers, json=body)
                self.assertEqual(400, response.status_code, response.text)
        self.read.assert_not_called()
        self.assertEqual([], self.app.state.intent_provider.requests)

    def test_plan_is_read_in_verified_owner_scope_and_move_creates_preview_only(self):
        from life_planner.planning import Planner
        from datetime import datetime

        proposal = Planner(self.owner, list(self.items)).propose_move(
            self.owner, "gym", datetime.fromisoformat("2026-11-27T18:00:00-05:00"))
        # A real persisted store result is bound to the same current revision.
        self.propose.return_value = replace(proposal, base_revision=7)
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(200, response.status_code, response.text)
        result = response.json()
        self.assertEqual("proposal", result["type"])
        self.assertEqual("week", result["plan_id"])
        self.assertEqual(7, result["base_revision"])
        self.assertEqual(proposal.id, result["proposal_id"])
        self.read.assert_called_once_with(self.owner, "week")
        self.propose.assert_called_once()
        self.assertEqual(self.owner, self.propose.call_args.args[0])
        self.assertEqual("week", self.propose.call_args.args[1])
        self.assertEqual(7, self.propose.call_args.kwargs["expected_revision"])
        self.apply.assert_not_called()
        request = self.app.state.intent_provider.requests[0]
        self.assertEqual(self.body["message"], request.message)
        self.assertIn("America/New_York", request.context_json)
        self.assertNotIn(self.owner, request.context_json)
        self.assertEqual("no-store", response.headers.get("cache-control"))

    def test_clarification_and_unsupported_return_typed_outcomes_without_writes(self):
        for answer, expected in (
                ('{"type":"clarification","question":"Which Friday?"}', "clarification"),
                ('{"type":"unsupported","reason":"I cannot change that item."}', "unsupported")):
            self.app.state.intent_provider = self.FakeProvider(answer)
            self.propose.reset_mock()
            response = self.client.post(self.url, headers=self.headers, json=self.body)
            self.assertEqual(200, response.status_code, response.text)
            self.assertEqual(expected, response.json()["type"])
            self.propose.assert_not_called()
            self.apply.assert_not_called()

    def test_continuation_is_plan_revision_bound_and_structured_for_interpreter(self):
        from datetime import datetime
        from life_planner.planning import Planner

        body = {**self.body, "message": "Gym at 6 pm", "continuation": {
            "plan_id": "week", "revision": 7,
            "original_request": "Move my workout to Friday",
            "question": "Which workout?", "answer": "Gym at 6 pm",
        }}
        proposal = Planner(self.owner, list(self.items)).propose_move(
            self.owner, "gym", datetime.fromisoformat("2026-11-27T18:00:00-05:00"))
        self.propose.return_value = replace(proposal, base_revision=7)
        self.app.state.intent_provider = self.FakeProvider(json.dumps({
            "type": "move", "item_id": "gym", "new_start": "2026-11-27T18:00:00-05:00"}))
        response = self.client.post(self.url, headers=self.headers, json=body)
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("proposal", response.json()["type"])
        request = self.app.state.intent_provider.requests[0]
        self.assertEqual("Gym at 6 pm", request.message)
        self.assertEqual({"original_request": "Move my workout to Friday",
                          "question": "Which workout?", "answer": "Gym at 6 pm"},
                         json.loads(request.clarification_json))
        self.propose.assert_called_once()
        self.apply.assert_not_called()

        self.app.state.intent_provider = self.FakeProvider(
            '{"type":"clarification","question":"unused"}')
        stale = {**body, "continuation": {**body["continuation"], "revision": 6}}
        response = self.client.post(self.url, headers=self.headers, json=stale)
        self.assertEqual(409, response.status_code)
        self.assertEqual([], self.app.state.intent_provider.requests)

        mismatched = {**body, "continuation": {**body["continuation"], "plan_id": "other"}}
        response = self.client.post(self.url, headers=self.headers, json=mismatched)
        self.assertEqual(409, response.status_code)
        self.assertEqual([], self.app.state.intent_provider.requests)

    def test_unowned_plan_is_indistinguishable_and_provider_failure_is_sanitized(self):
        self.read.side_effect = KeyError("PRIVATE EVENT TITLE")
        missing = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(404, missing.status_code)
        self.assertNotIn("PRIVATE", missing.text)
        self.assertEqual([], self.app.state.intent_provider.requests)
        self.read.side_effect = None
        self.app.state.intent_provider = self.FakeProvider(RuntimeError("PRIVATE API KEY AND MESSAGE"))
        failed = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(503, failed.status_code)
        self.assertNotIn("PRIVATE", failed.text)
        self.assertNotIn("fake-secret", failed.text)
        self.propose.assert_not_called()
        self.apply.assert_not_called()

    def test_invalid_provider_output_maps_to_sanitized_unavailable(self):
        self.app.state.intent_provider = self.FakeProvider('{"type":"move","item_id":"private",}')
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(503, response.status_code)
        self.assertEqual("ai_unavailable", response.json()["error"]["code"])
        self.assertNotIn("private", response.text)
        self.propose.assert_not_called()
        self.apply.assert_not_called()

    def test_stale_revision_becomes_safe_conflict_and_never_applies(self):
        self.propose.side_effect = ValueError("Stale proposal; generate a fresh proposal")
        response = self.client.post(self.url, headers=self.headers, json=self.body)
        self.assertEqual(409, response.status_code, response.text)
        self.assertEqual("plan_conflict", response.json()["error"]["code"])
        self.assertNotIn("gym", response.text.lower())
        self.apply.assert_not_called()


class AIProviderConfigurationTests(SignedIdentityFixture, unittest.TestCase):
    def test_disabled_by_default_and_secrets_are_redacted_from_settings_repr(self):
        from apps.api.config import Settings
        environment = {"DATABASE_URL": "postgresql://user:database-secret@localhost/db",
                      "AUTH_ISSUER": ISSUER, "AUTH_AUDIENCE": "life-planner-api",
                      "AUTH_JWKS_PATH": str(self.jwks_path), "OPENAI_API_KEY": "openai-secret",
                      "OPENAI_MODEL": "test-model"}
        with patch.dict(os.environ, environment, clear=True):
            settings = Settings.from_env()
        self.assertFalse(settings.ai_provider_enabled)
        self.assertEqual(0, settings.ai_daily_request_limit_per_account)
        self.assertEqual(0, settings.ai_short_window_request_limit_per_account)
        self.assertEqual(60, settings.ai_short_window_seconds)
        self.assertNotIn("openai-secret", repr(settings))
        self.assertNotIn("database-secret", repr(settings))

    def test_opt_in_requires_key_and_model_and_parses_explicit_flag(self):
        from apps.api.config import Settings
        environment = {"DATABASE_URL": "postgresql://user:pw@localhost/db", "AUTH_ISSUER": ISSUER,
                      "AUTH_AUDIENCE": "life-planner-api", "AUTH_JWKS_PATH": str(self.jwks_path),
                      "AI_PROVIDER_ENABLED": "true", "OPENAI_API_KEY": "unit-test-key",
                      "OPENAI_MODEL": "test-model"}
        with patch.dict(os.environ, environment, clear=True):
            settings = Settings.from_env()
        self.assertTrue(settings.ai_provider_enabled)
        with patch.dict(os.environ, {**environment, "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "12"}, clear=True):
            self.assertEqual(12, Settings.from_env().ai_daily_request_limit_per_account)
        with patch.dict(os.environ, {**environment,
                                     "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": "7",
                                     "AI_SHORT_WINDOW_SECONDS": "30"}, clear=True):
            configured = Settings.from_env()
            self.assertEqual(7, configured.ai_short_window_request_limit_per_account)
            self.assertEqual(30, configured.ai_short_window_seconds)
        for invalid in ("-1", "+1", "1.5", "10001", "١"):
            with patch.dict(os.environ, {**environment, "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": invalid}, clear=True):
                with self.subTest(limit=invalid), self.assertRaisesRegex(ValueError, "AI quota configuration"):
                    Settings.from_env()
        for invalid in ("-1", "+1", "1.5", "10001", "١"):
            with patch.dict(os.environ,
                            {**environment, "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": invalid},
                            clear=True):
                with self.subTest(short_limit=invalid), self.assertRaisesRegex(
                        ValueError, "AI burst limit configuration"):
                    Settings.from_env()
        for invalid in ("0", "-1", "+1", "1.5", "3601", "١"):
            with patch.dict(os.environ, {**environment, "AI_SHORT_WINDOW_SECONDS": invalid}, clear=True):
                with self.subTest(short_window=invalid), self.assertRaisesRegex(
                        ValueError, "AI burst window configuration"):
                    Settings.from_env()
        huge = "0" * 5000 + "1"
        for variable, message in (
                ("AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT", "AI quota configuration"),
                ("AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT", "AI burst limit configuration"),
                ("AI_SHORT_WINDOW_SECONDS", "AI burst window configuration")):
            with patch.dict(os.environ, {**environment, variable: huge}, clear=True):
                with self.subTest(variable=variable), self.assertRaisesRegex(ValueError, message):
                    Settings.from_env()
        with patch.dict(os.environ, {**environment, "OPENAI_MODEL": ""}, clear=True):
            with self.assertRaisesRegex(ValueError, "AI provider configuration"):
                Settings.from_env()
        with patch.dict(os.environ, {**environment, "AI_PROVIDER_ENABLED": "maybe"}, clear=True):
            with self.assertRaisesRegex(ValueError, "AI provider configuration"):
                Settings.from_env()


class RequestBoundsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = 0

        async def app(scope, receive, send):
            self.calls += 1
            await receive()
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        self.middleware = RequestBoundsMiddleware(app)

    async def request(self, receive):
        events = []

        async def send(event):
            events.append(event)

        await self.middleware({"type": "http", "method": "GET", "headers": []}, receive, send)
        return events

    async def complete(self):
        return {"type": "http.request", "body": b"", "more_body": False}

    def assert_error(self, events, status, code):
        self.assertEqual(status, events[0]["status"])
        self.assertEqual(code, json.loads(events[1]["body"])["error"]["code"])
        self.assertIn((b"cache-control", b"no-store"), events[0]["headers"])

    async def test_stalled_body_times_out_and_releases_slot(self):
        self.middleware._slots = BoundedSemaphore(1)

        async def stalled():
            await asyncio.Event().wait()

        with patch.object(RequestBoundsMiddleware, "BODY_TIMEOUT", 0.03):
            events = await asyncio.wait_for(self.request(stalled), timeout=1)
        self.assert_error(events, 408, "request_timeout")
        self.assertEqual(0, self.calls)
        self.assertEqual(200, (await self.request(self.complete))[0]["status"])

    async def test_dripping_body_cannot_extend_total_deadline(self):
        received = 0

        async def dripping():
            nonlocal received
            received += 1
            await asyncio.sleep(0.001)
            return {"type": "http.request", "body": b"", "more_body": True}

        with patch.object(RequestBoundsMiddleware, "BODY_TIMEOUT", 0.03):
            events = await asyncio.wait_for(self.request(dripping), timeout=1)
        self.assert_error(events, 408, "request_timeout")
        self.assertGreater(received, 1)
        self.assertEqual(0, self.calls)

    async def test_disconnect_releases_slot_without_invoking_application(self):
        self.middleware._slots = BoundedSemaphore(1)

        async def disconnected():
            return {"type": "http.disconnect"}

        self.assertEqual([], await self.request(disconnected))
        self.assertEqual(0, self.calls)
        self.assertEqual(200, (await self.request(self.complete))[0]["status"])

    async def test_saturation_rejects_extra_request_and_recovers(self):
        entered = 0
        full = asyncio.Event()
        release = asyncio.Event()

        async def held():
            nonlocal entered
            entered += 1
            if entered == 16:
                full.set()
            await release.wait()
            return await self.complete()

        tasks = [asyncio.create_task(self.request(held)) for _ in range(16)]
        try:
            await asyncio.wait_for(full.wait(), timeout=1)
            events = await self.request(self.complete)
            self.assert_error(events, 503, "temporarily_unavailable")
            self.assertIn((b"retry-after", b"1"), events[0]["headers"])
            self.assertEqual(0, self.calls)
        finally:
            release.set()
            results = await asyncio.gather(*tasks)
        self.assertTrue(all(result[0]["status"] == 200 for result in results))
        self.assertEqual(200, (await self.request(self.complete))[0]["status"])


if __name__ == "__main__":
    unittest.main()
