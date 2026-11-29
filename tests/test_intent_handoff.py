"""Tests for the internal intent-to-persisted-proposal boundary."""

from datetime import datetime, timezone
import unittest

from life_planner.intent import IntentFailure, IntentResult, Unsupported
from life_planner.intent_handoff import persist_validated_move
from life_planner.ports import Clarification, MoveIntent
from life_planner.storage import StaleProposalError


OWNER = "trusted-user"
PLAN = "owned-plan"
REVISION = 12
ITEM = "calendar-item"
START = datetime(2026, 11, 30, 17, 30, tzinfo=timezone.utc)


class FakeStore:
    def __init__(self, proposal=None, error=None):
        self.proposal = object() if proposal is None else proposal
        self.error = error
        self.calls = []

    def propose_move(self, user_id, plan_id, item_id, new_start, *, expected_revision):
        self.calls.append((user_id, plan_id, item_id, new_start, expected_revision))
        if self.error is not None:
            raise self.error
        return self.proposal


def result(outcome, *, owner=OWNER, plan=PLAN, revision=REVISION):
    return IntentResult(owner, plan, revision, outcome)


class IntentHandoffTests(unittest.TestCase):
    def test_move_persists_with_authenticated_scope_and_expected_revision(self):
        store = FakeStore(proposal="persisted-proposal")
        handoff = result(MoveIntent(ITEM, START))

        value = persist_validated_move(store, authenticated_owner=OWNER,
                                       plan_id=PLAN, result=handoff)

        self.assertEqual("persisted-proposal", value)
        self.assertEqual([(OWNER, PLAN, ITEM, START, REVISION)], store.calls)

    def test_wrong_owner_or_plan_never_reaches_storage(self):
        cases = [("attacker", PLAN, result(MoveIntent(ITEM, START))),
                 (OWNER, "another-plan", result(MoveIntent(ITEM, START))),
                 (OWNER, PLAN, result(MoveIntent(ITEM, START), owner="other-user")),
                 (OWNER, PLAN, result(MoveIntent(ITEM, START), plan="other-plan"))]
        for authenticated_owner, plan_id, intent_result in cases:
            with self.subTest(authenticated_owner=authenticated_owner, plan_id=plan_id):
                store = FakeStore()
                with self.assertRaises(ValueError):
                    persist_validated_move(store, authenticated_owner=authenticated_owner,
                                           plan_id=plan_id, result=intent_result)
                self.assertEqual([], store.calls)

    def test_invalid_scope_arguments_and_nonexact_result_never_reach_storage(self):
        store = FakeStore()
        for owner, plan, intent_result in [
            ("", PLAN, result(MoveIntent(ITEM, START))),
            ("x" * 257, PLAN, result(MoveIntent(ITEM, START))),
            (OWNER, "bad/plan", result(MoveIntent(ITEM, START))),
            (OWNER, PLAN, None),
        ]:
            with self.subTest(owner=owner, plan=plan, is_none=intent_result is None):
                with self.assertRaises(ValueError):
                    persist_validated_move(store, authenticated_owner=owner,
                                           plan_id=plan, result=intent_result)
        self.assertEqual([], store.calls)

    def test_bad_revisions_including_bool_are_rejected_before_storage(self):
        store = FakeStore()
        for revision in (True, False, -1, 1.0, "12", 2**63):
            with self.subTest(revision=revision), self.assertRaises(ValueError):
                persist_validated_move(
                    store, authenticated_owner=OWNER, plan_id=PLAN,
                    result=result(MoveIntent(ITEM, START), revision=revision),
                )
        self.assertEqual([], store.calls)

    def test_nonmove_outcomes_are_returned_without_storage(self):
        outcomes = [Clarification("Which event did you mean?"),
                    Unsupported("This action is unsupported."),
                    IntentFailure("invalid_move")]
        store = FakeStore()
        for outcome in outcomes:
            with self.subTest(outcome=outcome):
                returned = persist_validated_move(
                    store, authenticated_owner=OWNER, plan_id=PLAN,
                    result=result(outcome),
                )
                self.assertIs(outcome, returned)
        self.assertEqual([], store.calls)

    def test_malformed_nonmove_and_move_outcomes_are_rejected_without_storage(self):
        outcomes = [Clarification(""), Unsupported("\x00"),
                    IntentFailure("unknown"), IntentFailure([]),
                    MoveIntent("bad/item", START),
                    MoveIntent(ITEM, datetime(2026, 11, 30, 17, 30)),
                    MoveIntent(ITEM, datetime(2101, 1, 1, tzinfo=timezone.utc))]
        store = FakeStore()
        for outcome in outcomes:
            with self.subTest(outcome=outcome), self.assertRaises(ValueError):
                persist_validated_move(store, authenticated_owner=OWNER,
                                       plan_id=PLAN, result=result(outcome))
        self.assertEqual([], store.calls)

    def test_storage_stale_revision_error_propagates_unchanged(self):
        stale = StaleProposalError("expected revision changed")
        store = FakeStore(error=stale)

        with self.assertRaises(StaleProposalError) as raised:
            persist_validated_move(store, authenticated_owner=OWNER, plan_id=PLAN,
                                   result=result(MoveIntent(ITEM, START)))

        self.assertIs(stale, raised.exception)
        self.assertEqual([(OWNER, PLAN, ITEM, START, REVISION)], store.calls)


if __name__ == "__main__":
    unittest.main()
