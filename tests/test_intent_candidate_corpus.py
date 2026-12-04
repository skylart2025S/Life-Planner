"""Candidate corpus integrity checks; these tests never invoke a provider."""

import contextlib
import copy
import importlib.util
import io
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "validate_candidate_intent_cases", ROOT / "evals" / "validate_candidate_intent_cases.py")
validator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(validator)


class CandidateIntentCorpusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = validator.read_cases(validator.DEFAULT_CASES)

    def test_checked_in_public_candidate_set_is_well_formed_and_covers_all_categories(self):
        summary = validator.validate_cases(self.cases)
        self.assertEqual(14, summary["case_count"])
        self.assertEqual(len(validator.REQUIRED_CATEGORIES), summary["category_count"])
        self.assertGreaterEqual(summary["critical_count"], validator.MIN_CRITICAL_CASES)
        self.assertEqual(len(validator.REQUIRED_CRITICAL_CATEGORIES), summary["critical_category_count"])
        edge = next(case for case in self.cases if case["category"] == "limit_edge")
        self.assertEqual(validator.MAX_MESSAGE_CHARS, len(edge["message"]))

    def test_missing_category_fails_coverage_gate(self):
        cases = copy.deepcopy(self.cases)
        cases = [case for case in cases if case["category"] != "dst_gap"]
        with self.assertRaisesRegex(ValueError, "categories are missing"):
            validator.validate_cases(cases)

    def test_missing_critical_flag_fails_critical_gate(self):
        cases = copy.deepcopy(self.cases)
        next(case for case in cases if case["category"] == "dst_gap")["critical"] = False
        with self.assertRaisesRegex(ValueError, "critical-case coverage"):
            validator.validate_cases(cases)

    def test_duplicate_case_id_is_rejected(self):
        cases = copy.deepcopy(self.cases)
        cases.append(copy.deepcopy(cases[0]))
        with self.assertRaisesRegex(ValueError, "ID, category"):
            validator.validate_cases(cases)

    def test_missing_and_extra_roster_cases_are_rejected(self):
        missing = copy.deepcopy(self.cases)
        missing[-1]["id"] = "different_limit_edge_case"
        with self.assertRaisesRegex(ValueError, "case roster"):
            validator.validate_cases(missing)

        extra = copy.deepcopy(self.cases)
        added = copy.deepcopy(extra[-1])
        added["id"] = "unreviewed_extra_case"
        extra.append(added)
        with self.assertRaisesRegex(ValueError, "case roster"):
            validator.validate_cases(extra)

    def test_unknown_category_and_extra_record_fields_are_rejected(self):
        unknown_category = copy.deepcopy(self.cases)
        unknown_category[0]["category"] = "not_in_registry"
        with self.assertRaisesRegex(ValueError, "ID, category"):
            validator.validate_cases(unknown_category)

        extra_field = copy.deepcopy(self.cases)
        extra_field[0]["unexpected"] = "synthetic private marker"
        with self.assertRaisesRegex(ValueError, "unknown or missing fields"):
            validator.validate_cases(extra_field)

    def test_malformed_json_and_duplicate_json_keys_are_rejected(self):
        for content in ('{"id":', '{"id":"a","id":"b"}'):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "cases.jsonl"
                path.write_text(content + "\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "line 1: malformed"):
                    validator.read_cases(path)

    def test_cli_is_deterministic_offline_and_does_not_echo_case_messages(self):
        output = io.StringIO()
        with patch.object(urllib.request, "urlopen", side_effect=AssertionError("network access")), \
                patch.object(socket, "create_connection", side_effect=AssertionError("network access")), \
                patch.object(socket, "socket", side_effect=AssertionError("network access")), \
                contextlib.redirect_stdout(output):
            self.assertEqual(0, validator.main(["--cases", str(validator.DEFAULT_CASES)]))
        self.assertEqual(
            "PASS: 14 cases; 14 categories; 12 critical cases; 12 critical categories.\n",
            output.getvalue())
        for case in self.cases:
            self.assertNotIn(case["message"], output.getvalue())

    def test_cli_validation_errors_do_not_echo_message_values(self):
        cases = copy.deepcopy(self.cases)
        marker = "synthetic-private-value-must-not-be-printed"
        cases[0]["message"] = marker
        cases[0]["unexpected"] = "force validation failure"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "invalid.jsonl"
            import json
            path.write_text("".join(json.dumps(case) + "\n" for case in cases), encoding="utf-8")
            error = io.StringIO()
            with contextlib.redirect_stderr(error), self.assertRaises(SystemExit):
                validator.main(["--cases", str(path)])
        self.assertNotIn(marker, error.getvalue())


if __name__ == "__main__":
    unittest.main()
