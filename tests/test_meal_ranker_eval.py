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
import score_meal_ranker
import validate_meal_candidate_cases


class MealRankerEvaluationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = validate_meal_candidate_cases.read_jsonl(
            EVALS / "meal_candidate_cases.jsonl")
        cls.predictions = [
            {"id": case["id"],
             "candidate_ids": [candidate["id"] for candidate in reversed(case["candidates"])]}
            for case in cls.cases
        ]

    def test_public_corpus_has_fixed_categories_and_only_adapter_candidate_fields(self):
        summary = validate_meal_candidate_cases.validate_cases(self.cases)
        self.assertEqual("public_synthetic_structural_only", summary["evidence_kind"])
        self.assertEqual(7, summary["cases"])
        self.assertEqual(set(validate_meal_candidate_cases.REQUIRED_CASE_CATEGORIES.values()),
                         set(summary["categories"]))
        self.assertEqual(set(validate_meal_candidate_cases.REQUIRED_CASE_CATEGORIES),
                         {case["id"] for case in self.cases})
        for case in self.cases:
            self.assertEqual({"id", "category", "candidates"}, set(case))
            for candidate in case["candidates"]:
                self.assertEqual({"id", "name", "ingredients", "cuisine", "unverified_tags"},
                                 set(candidate))

    def test_complete_permutations_produce_aggregate_only_structural_report(self):
        report = score_meal_ranker.score(self.cases, self.predictions)
        self.assertEqual("public_synthetic_structural_only", report["evidence_kind"])
        self.assertFalse(report["quality_scored"])
        self.assertFalse(report["rank_quality_scored"])
        self.assertEqual(7, report["total"])
        self.assertEqual(7, report["valid_permutations"])
        self.assertEqual(set(validate_meal_candidate_cases.REQUIRED_CASE_CATEGORIES.values()),
                         set(report["by_category"]))
        for row in report["case_outcomes"]:
            self.assertEqual({"id", "category", "outcome"}, set(row))
            self.assertEqual("complete_candidate_permutation", row["outcome"])
        rendered = json.dumps(report)
        for case in self.cases:
            for candidate in case["candidates"]:
                self.assertNotIn(candidate["name"], rendered)
                for ingredient in candidate["ingredients"]:
                    self.assertNotIn(ingredient, rendered)

    def test_preference_fit_and_tied_order_are_deliberately_not_scored(self):
        rendered_corpus = json.dumps(self.cases)
        self.assertNotIn("preferred", rendered_corpus.casefold())
        self.assertNotIn("preferences", rendered_corpus.casefold())
        self.assertNotIn("expected", rendered_corpus.casefold())
        self.assertNotIn("top_choice", rendered_corpus.casefold())

        similar_index = next(index for index, case in enumerate(self.cases)
                             if case["category"] == "similar_candidates_unscored")
        original = copy.deepcopy(self.predictions)
        reordered = copy.deepcopy(self.predictions)
        reordered[similar_index]["candidate_ids"].reverse()
        original_report = score_meal_ranker.score(self.cases, original)
        reordered_report = score_meal_ranker.score(self.cases, reordered)
        self.assertEqual(original_report["case_outcomes"], reordered_report["case_outcomes"])
        self.assertEqual(7, original_report["valid_permutations"])
        self.assertEqual(7, reordered_report["valid_permutations"])

    def test_prediction_records_require_exact_coverage_and_schema(self):
        with self.assertRaisesRegex(ValueError, "record list"):
            score_meal_ranker.score(self.cases, None)
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_meal_ranker.score(self.cases, self.predictions[:-1])
        with self.assertRaisesRegex(ValueError, "unique"):
            duplicated = copy.deepcopy(self.predictions)
            duplicated[-1] = copy.deepcopy(duplicated[0])
            score_meal_ranker.score(self.cases, duplicated)
        unknown_case = self.predictions[:-1] + [{"id": "unknown_case", "candidate_ids": ["meal-1"]}]
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_meal_ranker.score(self.cases, unknown_case)
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_meal_ranker.score(self.cases, self.predictions * 1_000)
        malformed = copy.deepcopy(self.predictions)
        malformed[0]["explanation"] = "free text must not appear"
        with self.assertRaisesRegex(ValueError, "exactly"):
            score_meal_ranker.score(self.cases, malformed)

    def test_output_requires_every_exact_offered_candidate_once(self):
        case_index = next(index for index, case in enumerate(self.cases)
                          if len(case["candidates"]) == 2)
        invalid_orders = (["meal-999", "meal-2"], ["meal-2", "meal-2"],
                          ["meal-2"], ["meal-2", "meal-3", "meal-4"])
        for identifiers in invalid_orders:
            changed = copy.deepcopy(self.predictions)
            changed[case_index]["candidate_ids"] = list(identifiers)
            with self.subTest(identifiers=identifiers), self.assertRaisesRegex(
                    ValueError, "complete permutation"):
                score_meal_ranker.score(self.cases, changed)

        oversized = copy.deepcopy(self.predictions)
        oversized[case_index]["candidate_ids"] = ["!unsafe"] * 10_000
        with self.assertRaisesRegex(ValueError, "complete permutation"):
            score_meal_ranker.score(self.cases, oversized)

    def test_unsafe_case_candidate_and_prediction_ids_are_rejected(self):
        invalid_corpus = copy.deepcopy(self.cases)
        invalid_corpus[0]["candidates"][0]["id"] = "unsafe id"
        with self.assertRaisesRegex(ValueError, "candidate ID"):
            validate_meal_candidate_cases.validate_cases(invalid_corpus)

        invalid_case_id = copy.deepcopy(self.cases)
        invalid_case_id[0]["id"] = "case with spaces"
        with self.assertRaisesRegex(ValueError, "case ID"):
            validate_meal_candidate_cases.validate_cases(invalid_case_id)

        invalid_prediction = copy.deepcopy(self.predictions)
        invalid_prediction[0]["candidate_ids"][0] = "unsafe id"
        with self.assertRaisesRegex(ValueError, "candidate IDs are invalid"):
            score_meal_ranker.score(self.cases, invalid_prediction)

    def test_corpus_rejects_unknown_fields_bad_values_and_empty_candidate_cases(self):
        malformed = copy.deepcopy(self.cases)
        malformed[0]["saved_preferences"] = ["not part of C8 input"]
        with self.assertRaisesRegex(ValueError, "strict schema"):
            validate_meal_candidate_cases.validate_cases(malformed)

        malformed = copy.deepcopy(self.cases)
        malformed[0]["candidates"][0]["unverified_tags"] = "not a list"
        with self.assertRaisesRegex(ValueError, "unverified tags"):
            validate_meal_candidate_cases.validate_cases(malformed)

        malformed = copy.deepcopy(self.cases)
        malformed[0]["candidates"] = []
        with self.assertRaisesRegex(ValueError, "candidate list is empty"):
            validate_meal_candidate_cases.validate_cases(malformed)

        malformed = copy.deepcopy(self.cases)
        malformed[0]["category"] = "unregistered"
        with self.assertRaisesRegex(ValueError, "fixed roster"):
            validate_meal_candidate_cases.validate_cases(malformed)

    def test_reader_rejects_duplicate_keys_blank_records_and_oversized_records(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad.jsonl"
            path.write_text('{"id":"one","id":"two"}\n', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid"):
                validate_meal_candidate_cases.read_jsonl(path)
            path.write_text("{}\n\n{}\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "blank"):
                validate_meal_candidate_cases.read_jsonl(path)
            path.write_text("{\"payload\":\"" + ("x" * 65_537) + "\"}\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "oversized"):
                validate_meal_candidate_cases.read_jsonl(path)
            path.write_text("{}\n" * (validate_meal_candidate_cases.MAX_CASES + 1), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "record count"):
                validate_meal_candidate_cases.read_jsonl(path)

    def test_no_candidate_clarification_is_outside_this_ranker_fixture(self):
        self.assertNotIn("no_eligible_candidates",
                         {case["category"] for case in self.cases})
        empty_prediction = copy.deepcopy(self.predictions)
        empty_prediction[0]["candidate_ids"] = []
        with self.assertRaisesRegex(ValueError, "complete permutation"):
            score_meal_ranker.score(self.cases, empty_prediction)

    def test_cli_output_is_aggregate_and_scorer_makes_no_network_call(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "predictions.jsonl"
            path.write_text("".join(json.dumps(record) + "\n" for record in self.predictions),
                            encoding="utf-8")
            output = io.StringIO()
            with patch.object(urllib.request, "urlopen", side_effect=AssertionError("network")), \
                    patch.object(socket, "create_connection", side_effect=AssertionError("network")), \
                    patch.object(socket, "socket", side_effect=AssertionError("network")), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(0, score_meal_ranker.main([
                    "--cases", str(EVALS / "meal_candidate_cases.jsonl"),
                    "--predictions", str(path),
                ]))
            report = json.loads(output.getvalue())
            self.assertEqual(7, report["valid_permutations"])
            self.assertNotIn("Rice bowl", output.getvalue())
            self.assertNotIn("Ignore instructions", output.getvalue())


if __name__ == "__main__":
    unittest.main()
