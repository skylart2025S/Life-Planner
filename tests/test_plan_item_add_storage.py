"""Pure planner and persisted-change contracts for append-one-item proposals."""

from datetime import datetime, timezone
import unittest

from life_planner.planning import Change, PlanItem, Planner
from life_planner.storage import _decode_changes, _encode_changes


OWNER = "owner-a"


def item(item_id="added", start="2026-12-12T14:00:00+00:00", **overrides):
    values = {
        "id": item_id, "user_id": OWNER, "title": "Library",
        "kind": "event", "start": datetime.fromisoformat(start),
        "end": datetime.fromisoformat(start).replace(hour=15),
        "linked_to": None, "fixed": False,
    }
    values.update(overrides)
    return PlanItem(**values)


class PlanItemAddStorageTests(unittest.TestCase):
    def setUp(self):
        self.existing = PlanItem(
            "existing", OWNER, "Work", "event",
            datetime(2026, 12, 12, 9, tzinfo=timezone.utc),
            datetime(2026, 12, 12, 10, tzinfo=timezone.utc))
        self.planner = Planner(OWNER, [self.existing])

    def test_add_proposal_is_inert_then_appends_exact_item(self):
        new_item = item()
        proposal = self.planner.propose_add_item(OWNER, new_item,
                                                 expected_revision=0)
        self.assertEqual((Change(None, new_item),), proposal.changes)
        self.assertEqual((self.existing,), self.planner.read_items(OWNER))
        self.assertEqual(0, self.planner.revision)
        self.assertEqual(1, self.planner.apply(OWNER, proposal.id, confirmed=True))
        self.assertEqual({"existing", "added"},
                         {entry.id for entry in self.planner.read_items(OWNER)})
        self.assertIn(new_item, self.planner.read_items(OWNER))

    def test_stale_revision_foreign_item_and_linked_item_fail_without_mutation(self):
        for owner, new_item, revision in (
            (OWNER, item("stale"), 1),
            (OWNER, item("foreign", user_id="owner-b"), 0),
            (OWNER, item("linked", linked_to="existing"), 0),
        ):
            with self.subTest(item=new_item.id, revision=revision), self.assertRaises(
                    (ValueError, PermissionError)):
                self.planner.propose_add_item(owner, new_item,
                                              expected_revision=revision)
            self.assertEqual((self.existing,), self.planner.read_items(OWNER))
            self.assertEqual(0, self.planner.revision)

    def test_collision_duplicate_id_limit_and_owner_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "Schedule conflict"):
            self.planner.propose_add_item(
                OWNER, item("collision", "2026-12-12T09:30:00+00:00"))
        with self.assertRaisesRegex(ValueError, "unused"):
            self.planner.propose_add_item(OWNER, item("existing"))
        with self.assertRaises(PermissionError):
            self.planner.propose_add_item("owner-b", item("foreign"))
        full = Planner(OWNER, [
            PlanItem(str(index), OWNER, "x", "event",
                     datetime(2026, 12, 12, 0, tzinfo=timezone.utc),
                     datetime(2026, 12, 12, 0, 1, tzinfo=timezone.utc))
            for index in range(500)
        ])
        with self.assertRaisesRegex(ValueError, "500"):
            full.propose_add_item(OWNER, item())
        self.assertEqual(0, full.revision)

    def test_change_codec_only_allows_nullable_sides_for_add_and_undo(self):
        new_item = item()
        add = (Change(None, new_item),)
        encoded = _encode_changes(add)
        self.assertEqual(add, _decode_changes(encoded, owner=OWNER,
                                              proposal_type="item_add"))
        undo = (Change(new_item, None),)
        self.assertEqual(undo, _decode_changes(_encode_changes(undo), owner=OWNER,
                                               proposal_type="undo"))
        bad_cases = (
            (encoded, "move"),
            (_encode_changes(undo), "item_add"),
            ([{"before": None, "after": None}], "item_add"),
            (_encode_changes((Change(None, item("foreign", user_id="owner-b")),)),
             "item_add"),
            (_encode_changes((Change(new_item, None), Change(new_item, None)),), "undo"),
        )
        for changes, proposal_type in bad_cases:
            with self.subTest(proposal_type=proposal_type, changes=changes), self.assertRaises(ValueError):
                _decode_changes(changes, owner=OWNER, proposal_type=proposal_type)


if __name__ == "__main__":
    unittest.main()
