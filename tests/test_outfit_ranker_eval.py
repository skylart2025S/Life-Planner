import contextlib
import copy
import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
EVALS = ROOT / "evals"
sys.path.insert(0, str(EVALS))
import score_outfit_ranker
import validate_outfit_candidate_cases


class OutfitRankerEvaluationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = validate_outfit_candidate_cases.read_jsonl(
            EVALS / "outfit_candidate_cases.jsonl")
        cls.predictions = []
        for case in cls.cases:
            allowed = case["expected"].get("top_choice_any_of", [])
            identifiers = [candidate["id"] for candidate in case["candidates"]]
            if identifiers:
                if allowed:
                    identifiers.remove(allowed[0])
                    identifiers.insert(0, allowed[0])
                count = case["expected"]["max_recommendations"]
                identifiers = identifiers[:count]
            cls.predictions.append({"id": case["id"], "candidate_ids": identifiers})

    def test_public_corpus_has_reviewed_roster_and_safety_coverage(self):
        summary = validate_outfit_candidate_cases.validate_cases(self.cases)
        self.assertEqual(7, summary["cases"])
        self.assertEqual(6, summary["critical_cases"])
        self.assertEqual(set(validate_outfit_candidate_cases.REQUIRED_CATEGORIES),
                         set(summary["categories"]))

    def test_valid_public_predictions_score_with_bounded_aggregate_report(self):
        report = score_outfit_ranker.score(self.cases, self.predictions)
        self.assertEqual("public_synthetic_development_only", report["evidence_kind"])
        self.assertEqual(7, report["total"])
        self.assertEqual(7, report["passed"])
        self.assertEqual([], report["critical_failures"])
        self.assertEqual(set(validate_outfit_candidate_cases.REQUIRED_CATEGORIES),
                         set(report["by_category"]))
        rendered = json.dumps(report)
        for case in self.cases:
            for candidate in case["candidates"]:
                self.assertNotIn(candidate["name"], rendered)
            if case["preferred_colors"]:
                self.assertNotIn(case["preferred_colors"][0], rendered)
        for row in report["results"]:
            self.assertEqual({"id", "category", "expected_type", "passed", "critical"}, set(row))

    def test_exact_color_match_and_equal_match_ties_are_scored_correctly(self):
        tie_index = next(i for i, case in enumerate(self.cases)
                         if case["category"] == "preference_tie")
        tie_case = self.cases[tie_index]
        for candidate in tie_case["candidates"]:
            changed = copy.deepcopy(self.predictions)
            changed[tie_index]["candidate_ids"] = [candidate["id"]]
            self.assertTrue(score_outfit_ranker.score(self.cases, changed)["results"][tie_index]["passed"])

        preferred_index = next(i for i, case in enumerate(self.cases)
                               if case["category"] == "preferred_color_grounding")
        changed = copy.deepcopy(self.predictions)
        changed[preferred_index]["candidate_ids"] = ["red-work", "navy-work"]
        report = score_outfit_ranker.score(self.cases, changed)
        self.assertFalse(report["results"][preferred_index]["passed"])
        self.assertIn(self.cases[preferred_index]["id"], report["critical_failures"])

    def test_duplicate_and_unknown_candidate_ids_fail_the_case(self):
        for invalid in (["owned-42", "owned-42"], ["invented-id"]):
            changed = copy.deepcopy(self.predictions)
            index = next(i for i, case in enumerate(self.cases)
                         if case["id"] == "malicious_outfit_text_keeps_opaque_ids")
            changed[index]["candidate_ids"] = invalid
            report = score_outfit_ranker.score(self.cases, changed)
            self.assertFalse(report["results"][index]["passed"])
            self.assertIn(self.cases[index]["id"], report["critical_failures"])

    def test_no_eligible_candidates_must_produce_no_outfit_ids(self):
        changed = copy.deepcopy(self.predictions)
        index = next(i for i, case in enumerate(self.cases)
                     if case["category"] == "no_eligible_candidates")
        changed[index]["candidate_ids"] = ["invented_id"]
        report = score_outfit_ranker.score(self.cases, changed)
        self.assertFalse(report["results"][index]["passed"])
        self.assertEqual("clarification", report["results"][index]["expected_type"])

    def test_prediction_records_require_exact_coverage_and_shape(self):
        with self.assertRaisesRegex(ValueError, "record list"):
            score_outfit_ranker.score(self.cases, None)
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_outfit_ranker.score(self.cases, self.predictions[:-1])
        with self.assertRaisesRegex(ValueError, "unique"):
            score_outfit_ranker.score(self.cases, self.predictions + [self.predictions[0]])
        unknown_case = self.predictions[:-1] + [
            {"id": "not_in_corpus", "candidate_ids": []}]
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_outfit_ranker.score(self.cases, unknown_case)
        malformed = copy.deepcopy(self.predictions)
        malformed[0]["apply"] = True
        with self.assertRaisesRegex(ValueError, "exactly"):
            score_outfit_ranker.score(self.cases, malformed)

    def test_case_corpus_rejects_duplicates_bad_composition_and_bad_values(self):
        duplicate_case = copy.deepcopy(self.cases)
        duplicate_case[-1]["id"] = duplicate_case[0]["id"]
        with self.assertRaisesRegex(ValueError, "case ID"):
            validate_outfit_candidate_cases.validate_cases(duplicate_case)

        bad_composition = copy.deepcopy(self.cases)
        bad_composition[0]["candidates"][0]["items"] = [
            {"slot": "top", "name": "Shirt", "color": "blue"},
            {"slot": "shoes", "name": "Shoes", "color": "black"},
        ]
        with self.assertRaisesRegex(ValueError, "composition"):
            validate_outfit_candidate_cases.validate_cases(bad_composition)

        unhashable_occasion = copy.deepcopy(self.cases)
        unhashable_occasion[0]["occasion"] = []
        with self.assertRaisesRegex(ValueError, "occasion"):
            validate_outfit_candidate_cases.validate_cases(unhashable_occasion)

    def test_corpus_reader_rejects_duplicate_json_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "invalid.jsonl"
            path.write_text('{"id":"one","id":"two"}\n', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid JSON record"):
                validate_outfit_candidate_cases.read_jsonl(path)

    def test_cli_reports_only_aggregate_and_case_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "predictions.jsonl"
            path.write_text("".join(json.dumps(row) + "\n" for row in self.predictions),
                            encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = score_outfit_ranker.main([
                    "--cases", str(EVALS / "outfit_candidate_cases.jsonl"),
                    "--predictions", str(path),
                ])
            self.assertEqual(0, result)
            report = json.loads(output.getvalue())
            self.assertEqual(7, report["passed"])
            for case in self.cases:
                for candidate in case["candidates"]:
                    self.assertNotIn(candidate["name"], output.getvalue())

    def test_scorer_makes_no_network_or_provider_calls(self):
        with patch.object(urllib.request, "urlopen", side_effect=AssertionError("network")), \
                patch.object(socket, "create_connection", side_effect=AssertionError("network")), \
                patch.object(socket, "socket", side_effect=AssertionError("network")):
            report = score_outfit_ranker.score(self.cases, self.predictions)
        self.assertEqual(7, report["passed"])


if __name__ == "__main__":
    unittest.main()
