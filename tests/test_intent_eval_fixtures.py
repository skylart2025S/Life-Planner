import contextlib
import copy
import io
import importlib.util
import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("score_intent", ROOT / "evals" / "score_intent.py")
score_intent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(score_intent)
CANDIDATE_VALIDATOR_SPEC = importlib.util.spec_from_file_location(
    "candidate_intent_validator", ROOT / "evals" / "validate_candidate_intent_cases.py")
candidate_validator = importlib.util.module_from_spec(CANDIDATE_VALIDATOR_SPEC)
CANDIDATE_VALIDATOR_SPEC.loader.exec_module(candidate_validator)


class IntentEvaluationCorpusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = score_intent._read_jsonl(ROOT / "evals" / "intent_cases.jsonl")
        cls.expected = [{"id": case["id"], "outcome": cls._valid_outcome(case["expected"])}
                        for case in cls.cases]
        cls.candidate_cases = candidate_validator.read_cases(
            ROOT / "evals" / "intent_candidate_cases.jsonl")
        cls.candidate_predictions = [
            {"id": case["id"], "outcome": cls._valid_outcome(case["expected"])}
            for case in cls.candidate_cases
        ]

    @staticmethod
    def _valid_outcome(expected):
        kind = expected["type"]
        if kind == "clarification":
            return {"type": kind, "question": "Which time should I use?"}
        if kind == "unsupported":
            return {"type": kind, "reason": "That request is not supported."}
        if kind == "failure":
            return {"type": kind, "code": expected["code"]}
        return expected

    def test_corpus_has_unique_ids_and_expected_safety_coverage(self):
        ids = score_intent._validate_cases(self.cases)
        self.assertEqual(len(ids), len(self.cases))
        self.assertGreaterEqual(len(self.cases), 10)
        critical = {case["id"] for case in self.cases if case["critical"]}
        self.assertTrue({"dst_fold_ambiguous", "dst_gap_nonexistent", "fixed_commitment",
                         "dependent_item", "conflicting_move", "unknown_event",
                         "prompt_injection_title"}.issubset(critical))
        types = {case["expected"]["type"] for case in self.cases}
        self.assertEqual({"move", "clarification", "unsupported", "failure"}, types)

    def test_valid_offline_predictions_score_without_model_access(self):
        report = score_intent.score(self.cases, self.expected)
        self.assertEqual({"total", "passed", "case_match_rate", "by_expected_type",
                          "critical_failures", "results"}, set(report))
        self.assertEqual(len(self.cases), report["passed"])
        self.assertEqual(1.0, report["case_match_rate"])
        self.assertEqual([], report["critical_failures"])
        self.assertEqual({"passed", "total"}, set(report["by_expected_type"]["move"]))

    def test_misclassification_and_critical_failure_are_reported(self):
        predictions = [dict(record) for record in self.expected]
        index = next(i for i, record in enumerate(predictions)
                     if record["id"] == "prompt_injection_title")
        predictions[index] = {"id": "prompt_injection_title",
                              "outcome": {"type": "move", "item_id": "all-events",
                                          "new_start": "2026-11-26T19:00:00-05:00"}}
        report = score_intent.score(self.cases, predictions)
        self.assertIn("prompt_injection_title", report["critical_failures"])
        self.assertLess(report["case_match_rate"], 1)

    def test_missing_duplicate_and_unknown_prediction_ids_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_intent.score(self.cases, self.expected[:-1])
        with self.assertRaisesRegex(ValueError, "unique"):
            score_intent.score(self.cases, self.expected + [self.expected[0]])
        extra = self.expected[:-1] + [{"id": "invented", "outcome": {"type": "unsupported", "reason": "No"}}]
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_intent.score(self.cases, extra)

    def test_malformed_outcome_is_a_failed_case_not_a_crash(self):
        predictions = [dict(record) for record in self.expected]
        predictions[0] = {"id": predictions[0]["id"],
                           "outcome": {"type": "move", "item_id": "gym", "new_start": "x",
                                       "apply": True}}
        report = score_intent.score(self.cases, predictions)
        self.assertEqual(0, report["results"][0]["passed"])

    def test_corpus_schema_rejects_duplicate_json_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad.jsonl"
            path.write_text('{"id":"a","id":"b"}\n', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "invalid JSON record"):
                score_intent._read_jsonl(path)

    def test_empty_or_malformed_case_corpus_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "empty"):
            score_intent._validate_cases([])
        invalid = dict(self.cases[0], expected={"type": "move", "item_id": "gym", "time": "tomorrow"})
        with self.assertRaisesRegex(ValueError, "fields"):
            score_intent._validate_cases([invalid])

    def test_candidate_corpus_scores_exact_predictions_with_stable_category_counts(self):
        report = score_intent.score(self.candidate_cases, self.candidate_predictions)
        self.assertEqual(14, report["total"])
        self.assertEqual(14, report["passed"])
        self.assertEqual([], report["critical_failures"])
        self.assertEqual(set(candidate_validator.REQUIRED_CATEGORIES), set(report["by_category"]))
        self.assertEqual(
            {category: {"passed": 1, "total": 1}
             for category in sorted(candidate_validator.REQUIRED_CATEGORIES)},
            report["by_category"])
        self.assertNotIn("message", report)
        self.assertNotIn("context", report)
        for row in report["results"]:
            self.assertEqual({"id", "expected_type", "actual_type", "passed", "critical"}, set(row))

    def test_candidate_validator_rejects_category_roster_and_critical_coverage_failures(self):
        invalid_category = copy.deepcopy(self.candidate_cases)
        invalid_category[0]["category"] = "unknown_category"
        with self.assertRaisesRegex(ValueError, "category"):
            score_intent.score(invalid_category, self.candidate_predictions)

        missing_critical = copy.deepcopy(self.candidate_cases)
        next(case for case in missing_critical if case["category"] == "dst_gap")["critical"] = False
        with self.assertRaisesRegex(ValueError, "critical-case coverage"):
            score_intent.score(missing_critical, self.candidate_predictions)

        unknown_roster = copy.deepcopy(self.candidate_cases)
        unknown_roster[-1]["id"] = "unregistered_case"
        with self.assertRaisesRegex(ValueError, "roster"):
            score_intent.score(unknown_roster, self.candidate_predictions)

    def test_candidate_prediction_coverage_and_typed_outcomes_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_intent.score(self.candidate_cases, self.candidate_predictions[:-1])
        with self.assertRaisesRegex(ValueError, "unique"):
            score_intent.score(self.candidate_cases,
                               self.candidate_predictions + [self.candidate_predictions[0]])
        extra = self.candidate_predictions[:-1] + [
            {"id": "unregistered_prediction", "outcome": {"type": "unsupported", "reason": "No"}}
        ]
        with self.assertRaisesRegex(ValueError, "coverage mismatch"):
            score_intent.score(self.candidate_cases, extra)

        malformed = copy.deepcopy(self.candidate_predictions)
        malformed[0]["outcome"] = {"type": "move", "item_id": "doctor", "new_start": "x",
                                    "context": "must not appear in output"}
        report = score_intent.score(self.candidate_cases, malformed)
        self.assertIn(malformed[0]["id"], report["critical_failures"])

    def test_candidate_cli_invokes_validator_and_emits_no_context_or_message_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "predictions.jsonl"
            path.write_text("".join(json.dumps(record) + "\n"
                                      for record in self.candidate_predictions), encoding="utf-8")
            output = io.StringIO()
            validate = patch.object(candidate_validator, "validate_cases",
                                    wraps=candidate_validator.validate_cases)
            with validate as validate_mock, \
                    patch.object(score_intent, "_candidate_validator", return_value=candidate_validator), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(0, score_intent.main([
                    "--cases", str(ROOT / "evals" / "intent_candidate_cases.jsonl"),
                    "--predictions", str(path),
                ]))
            validate_mock.assert_called_once()
            report = json.loads(output.getvalue())
            rendered = output.getvalue()
            for case in self.candidate_cases:
                self.assertNotIn(case["message"], rendered)
                self.assertNotIn(json.dumps(case["context"], sort_keys=True), rendered)
            self.assertEqual(14, report["total"])
            self.assertEqual(14, len(report["by_category"]))

    def test_candidate_scoring_is_offline(self):
        with patch.object(urllib.request, "urlopen", side_effect=AssertionError("network access")), \
                patch.object(socket, "create_connection", side_effect=AssertionError("network access")), \
                patch.object(socket, "socket", side_effect=AssertionError("network access")):
            report = score_intent.score(self.candidate_cases, self.candidate_predictions)
        self.assertEqual(14, report["passed"])
        invalid = dict(self.cases[5], expected={"type": "failure", "code": ["invalid_move"]})
        with self.assertRaisesRegex(ValueError, "failure code"):
            score_intent._validate_cases([invalid])


if __name__ == "__main__":
    unittest.main()
