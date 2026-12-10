import json
import tempfile
import unittest
from pathlib import Path

from scripts.ai_activation_preflight import build_report


class AiActivationPreflightTests(unittest.TestCase):
    def test_defaults_are_disabled_and_report_no_live_request(self):
        report = build_report({})

        self.assertFalse(report["activation_ready"])
        self.assertFalse(report["provider_request_sent"])
        self.assertFalse(report["configuration_changed"])
        self.assertEqual(report["chat"]["provider_enabled"], "false")
        self.assertEqual(report["chat"]["daily_request_limit"], "zero")
        self.assertEqual(report["chat"]["short_window_request_limit"], "zero")
        self.assertEqual(report["chat"]["short_window_seconds"], "positive")
        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"], "database_url_missing")
        self.assertEqual(report["outfit_ranking"]["first_route_config_blocker_after_startup_auth"], "database_url_missing")
        self.assertEqual(report["meal_ranking"]["provider_enabled"], "false")
        self.assertEqual(report["meal_ranking"]["first_route_config_blocker_after_startup_auth"], "database_url_missing")

    def test_reports_first_route_gate_without_revealing_values(self):
        with tempfile.TemporaryDirectory() as directory:
            jwks = Path(directory) / "trusted-jwks.json"
            jwks.write_text("not parsed by preflight", encoding="utf-8")
            env = {
                "DATABASE_URL": "postgresql://private-user:private-password@db/private",
                "AUTH_ISSUER": "https://identity.example/private-tenant",
                "AUTH_AUDIENCE": "private-audience",
                "AUTH_JWKS_PATH": str(jwks),
                "AI_PROVIDER_ENABLED": "true",
                "AI_OUTFIT_RANKING_ENABLED": "true",
                "AI_MEAL_RANKING_ENABLED": "true",
                "OPENAI_API_KEY": "sk-private-test-key",
                "OPENAI_MODEL": "private-model-name",
                "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "12",
                "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": "8",
                "AI_SHORT_WINDOW_SECONDS": "60",
            }

            report = build_report(env)
            serialized = json.dumps(report)
            self.assertIsNone(report["startup"]["first_startup_blocker"])
            self.assertIsNone(report["chat"]["first_route_config_blocker_after_startup_auth"])
            self.assertIsNone(report["outfit_ranking"]["first_route_config_blocker_after_startup_auth"])
            self.assertIsNone(report["meal_ranking"]["first_route_config_blocker_after_startup_auth"])
            # A positive request cap still does not establish a dollar budget or release readiness.
            self.assertFalse(report["activation_ready"])
            # Check that the API's next default-deny gate is reported when the cap is zero.
            env["AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT"] = "0"
            zero_cap_report = build_report(env)

        self.assertEqual(zero_cap_report["chat"]["first_route_config_blocker_after_startup_auth"], "daily_request_limit_is_zero")
        self.assertEqual(zero_cap_report["outfit_ranking"]["first_route_config_blocker_after_startup_auth"], "daily_request_limit_is_zero")
        self.assertEqual(zero_cap_report["meal_ranking"]["first_route_config_blocker_after_startup_auth"], "daily_request_limit_is_zero")
        for private_value in ("private-password", "private-tenant", "private-audience", "sk-private-test-key", "private-model-name"):
            self.assertNotIn(private_value, serialized)
            self.assertNotIn(private_value, json.dumps(zero_cap_report))

    def test_missing_provider_key_precedes_model_and_quota(self):
        with tempfile.TemporaryDirectory() as directory:
            jwks = Path(directory) / "keys.json"
            jwks.touch()
            env = {
                "DATABASE_URL": "postgresql://localhost/app",
                "AUTH_ISSUER": "issuer",
                "AUTH_AUDIENCE": "audience",
                "AUTH_JWKS_PATH": str(jwks),
                "AI_PROVIDER_ENABLED": "true",
                "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "3",
                "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": "8",
            }

            report = build_report(env)

        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"], "server_api_key_missing")

    def test_missing_trusted_jwks_file_is_reported_without_reading_it(self):
        report = build_report({
            "DATABASE_URL": "configured",
            "AUTH_ISSUER": "configured",
            "AUTH_AUDIENCE": "configured",
            "AUTH_JWKS_PATH": "/path/that/does/not/exist",
        })

        self.assertEqual(report["startup"]["first_startup_blocker"], "trusted_jwks_file_missing")
        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"], "trusted_jwks_file_missing")

    def test_invalid_flag_quota_and_missing_jwks_are_safe_blockers(self):
        report = build_report({
            "DATABASE_URL": "configured",
            "AUTH_ISSUER": "configured",
            "AUTH_AUDIENCE": "configured",
            "AUTH_JWKS_PATH": "/path/that/does/not/exist",
            "AI_PROVIDER_ENABLED": "yes",
            "AI_MEAL_RANKING_ENABLED": "broken",
            "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "9999999999999999999999999999999999999999",
        })

        self.assertEqual(report["startup"]["first_startup_blocker"], "provider_flag_invalid")
        self.assertEqual(report["chat"]["provider_enabled"], "invalid")
        self.assertEqual(report["chat"]["daily_request_limit"], "invalid")
        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"], "provider_flag_invalid")
        self.assertEqual(report["meal_ranking"]["provider_enabled"], "invalid")
        self.assertEqual(report["meal_ranking"]["first_route_config_blocker_after_startup_auth"], "provider_flag_invalid")

    def test_invalid_meal_flag_is_reported_as_startup_blocker(self):
        with tempfile.TemporaryDirectory() as directory:
            jwks = Path(directory) / "keys.json"
            jwks.touch()
            report = build_report({
                "DATABASE_URL": "configured",
                "AUTH_ISSUER": "configured",
                "AUTH_AUDIENCE": "configured",
                "AUTH_JWKS_PATH": str(jwks),
                "AI_MEAL_RANKING_ENABLED": "yes",
            })

        self.assertEqual(report["startup"]["first_startup_blocker"], "provider_flag_invalid")
        self.assertEqual(report["meal_ranking"]["provider_enabled"], "invalid")
        self.assertEqual(report["meal_ranking"]["first_route_config_blocker_after_startup_auth"],
                         "provider_flag_invalid")

    def test_invalid_shared_quota_prevents_startup_even_when_routes_are_disabled(self):
        report = build_report({"AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "10001"})

        self.assertEqual(report["startup"]["first_startup_blocker"], "daily_request_limit_invalid")
        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"], "daily_request_limit_invalid")

    def test_quota_parsing_matches_server_zero_padding_and_maximum(self):
        for value, expected in (("000000", "zero"), ("00012", "positive"),
                                ("10000", "positive"), ("10001", "invalid")):
            with self.subTest(value=value):
                report = build_report({"AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": value})
                self.assertEqual(report["chat"]["daily_request_limit"], expected)

    def test_short_window_limit_and_window_validation_match_server(self):
        for value, expected in (("000000", "zero"), ("00008", "positive"),
                                ("10000", "positive"), ("10001", "invalid")):
            with self.subTest(short_limit=value):
                report = build_report({"AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": value})
                self.assertEqual(report["chat"]["short_window_request_limit"], expected)
        for value, expected in (("1", "positive"), ("00060", "positive"),
                                ("3600", "positive"), ("0", "invalid"),
                                ("3601", "invalid"), ("1.5", "invalid")):
            with self.subTest(short_seconds=value):
                report = build_report({"AI_SHORT_WINDOW_SECONDS": value})
                self.assertEqual(report["chat"]["short_window_seconds"], expected)

    def test_oversized_numeric_values_are_invalid_before_integer_conversion(self):
        huge = "0" * 5000 + "1"
        report = build_report({
            "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": huge,
            "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": huge,
            "AI_SHORT_WINDOW_SECONDS": huge,
        })
        self.assertEqual(report["startup"]["first_startup_blocker"],
                         "daily_request_limit_invalid")
        self.assertEqual(report["chat"]["daily_request_limit"], "invalid")
        self.assertEqual(report["chat"]["short_window_request_limit"], "invalid")
        self.assertEqual(report["chat"]["short_window_seconds"], "invalid")

    def test_zero_short_window_limit_is_first_route_blocker_after_daily_cap(self):
        with tempfile.TemporaryDirectory() as directory:
            jwks = Path(directory) / "keys.json"
            jwks.touch()
            env = {
                "DATABASE_URL": "configured",
                "AUTH_ISSUER": "configured",
                "AUTH_AUDIENCE": "configured",
                "AUTH_JWKS_PATH": str(jwks),
                "AI_PROVIDER_ENABLED": "true",
                "OPENAI_API_KEY": "present-only",
                "OPENAI_MODEL": "present-only",
                "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "12",
                "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": "0",
            }
            report = build_report(env)

        self.assertEqual(report["chat"]["first_route_config_blocker_after_startup_auth"],
                         "short_window_request_limit_is_zero")

    def test_valid_runtime_presence_does_not_claim_release_readiness(self):
        with tempfile.TemporaryDirectory() as directory:
            jwks = Path(directory) / "keys.json"
            jwks.touch()
            env = {
                "DATABASE_URL": "configured",
                "AUTH_ISSUER": "configured",
                "AUTH_AUDIENCE": "configured",
                "AUTH_JWKS_PATH": str(jwks),
                "AI_PROVIDER_ENABLED": "true",
                "AI_OUTFIT_RANKING_ENABLED": "true",
                "AI_MEAL_RANKING_ENABLED": "true",
                "OPENAI_API_KEY": "present-only",
                "OPENAI_MODEL": "present-only",
                "AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT": "1",
                "AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT": "4",
                "AI_SHORT_WINDOW_SECONDS": "30",
            }

            report = build_report(env)

        self.assertIsNone(report["chat"]["first_route_config_blocker_after_startup_auth"])
        self.assertIsNone(report["outfit_ranking"]["first_route_config_blocker_after_startup_auth"])
        self.assertIsNone(report["meal_ranking"]["first_route_config_blocker_after_startup_auth"])
        self.assertFalse(report["activation_ready"])
        self.assertGreaterEqual(len(report["manual_release_gates"]), 4)


if __name__ == "__main__":
    unittest.main()
