"""Persist a validated AI move as an owned, revision-bound proposal.

This internal handoff trusts the authenticated owner and selected plan supplied by
its caller. Provider output is never authority for either scope. A persisted result
is still a proposal; this module never applies it or treats it as user confirmation.
"""

from datetime import datetime
import re
from typing import Protocol

from life_planner.intent import IntentFailure, IntentResult, Unsupported
from life_planner.planning import Proposal, utc
from life_planner.ports import Clarification, MoveIntent


_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_MAX_REVISION = 2**63 - 1
_MAX_REPLY_CHARS = 500


class ProposalStore(Protocol):
    def propose_move(self, user_id: str, plan_id: str, item_id: str,
                     new_start: datetime, *, expected_revision: int) -> Proposal:
        """Persist a proposal only when the owned plan has the expected revision."""
        ...


def _valid_text(value: object) -> bool:
    if type(value) is not str or not value.strip() or len(value) > _MAX_REPLY_CHARS or "\x00" in value:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _validate_move(move: MoveIntent) -> None:
    if type(move.item_id) is not str or _ID.fullmatch(move.item_id) is None:
        raise ValueError("Invalid move item ID")
    if type(move.new_start) is not datetime:
        raise ValueError("Invalid move time")
    try:
        normalized = utc(move.new_start)
    except (TypeError, ValueError, OverflowError):
        raise ValueError("Invalid move time") from None
    if not 2000 <= move.new_start.year <= 2100 or not 2000 <= normalized.year <= 2100:
        raise ValueError("Move time outside supported range")


def _validate_outcome(outcome: object) -> None:
    if type(outcome) is MoveIntent:
        _validate_move(outcome)
    elif type(outcome) is Clarification:
        if not _valid_text(outcome.question):
            raise ValueError("Invalid clarification")
    elif type(outcome) is Unsupported:
        if not _valid_text(outcome.reason):
            raise ValueError("Invalid unsupported result")
    elif type(outcome) is IntentFailure:
        if (type(outcome.code) is not str
                or outcome.code not in {"timeout", "provider_error", "invalid_output", "invalid_move"}):
            raise ValueError("Invalid intent failure")
    else:
        raise ValueError("Invalid intent outcome")


def persist_validated_move(store: ProposalStore, *, authenticated_owner: str,
                           plan_id: str, result: IntentResult
                           ) -> Proposal | Clarification | Unsupported | IntentFailure:
    """Persist only a well-formed move bound to the caller's current plan scope.

    Non-move outcomes are returned unchanged and never touch storage. Invalid or
    cross-scope results raise ``ValueError``. The storage adapter must compare
    ``expected_revision`` while holding its plan lock; stale-revision errors are
    intentionally allowed to propagate to the caller.
    """
    if (type(authenticated_owner) is not str or not authenticated_owner.strip()
            or len(authenticated_owner) > 256 or "\x00" in authenticated_owner):
        raise ValueError("Invalid authenticated owner")
    if type(plan_id) is not str or _ID.fullmatch(plan_id) is None:
        raise ValueError("Invalid plan ID")
    if type(result) is not IntentResult:
        raise ValueError("Invalid intent result")
    if (type(result.owner_id) is not str or result.owner_id != authenticated_owner
            or type(result.plan_id) is not str or result.plan_id != plan_id):
        raise ValueError("Intent result scope mismatch")
    if (type(result.base_revision) is not int
            or not 0 <= result.base_revision <= _MAX_REVISION):
        raise ValueError("Invalid intent result revision")
    _validate_outcome(result.outcome)

    if type(result.outcome) is not MoveIntent:
        return result.outcome

    # The store performs the revision comparison inside the same transaction that
    # creates the proposal, avoiding a read/check/write race.
    return store.propose_move(
        authenticated_owner,
        plan_id,
        result.outcome.item_id,
        result.outcome.new_start,
        expected_revision=result.base_revision,
    )
