import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("score_intent", ROOT / "evals" / "score_intent.py")
score_intent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(score_intent)


class IntentEvaluationCorpusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = score_intent._read_jsonl(ROOT / "evals" / "intent_cases.jsonl")
        cls.expected = [{"id": case["id"], "outcome": cls._valid_outcome(case["expected"])}
                        for case in cls.cases]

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
        invalid = dict(self.cases[5], expected={"type": "failure", "code": ["invalid_move"]})
        with self.assertRaisesRegex(ValueError, "failure code"):
            score_intent._validate_cases([invalid])


if __name__ == "__main__":
    unittest.main()
