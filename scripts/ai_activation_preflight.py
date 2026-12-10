#!/usr/bin/env python3
"""Read-only, no-network readiness check for the optional live AI routes.

This reports configuration presence only. It never prints environment values,
loads credentials into the API, edits flags, validates identity, or calls a
provider. A positive request count is not a spending budget.
"""

import json
import os
from pathlib import Path


def _configured(env, name):
    value = env.get(name, "")
    return isinstance(value, str) and bool(value.strip())


def _flag(env, name):
    value = env.get(name, "false")
    if not isinstance(value, str):
        return "invalid"
    normalized = value.strip().lower()
    return normalized if normalized in ("true", "false") else "invalid"


def _quota_state(env):
    raw = env.get("AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT", "0")
    if (not isinstance(raw, str) or not raw.isascii() or not raw.isdecimal()
            or len(raw) > 16):
        return "invalid"
    normalized = raw.lstrip("0") or "0"
    if len(normalized) > 5 or (len(normalized) == 5 and normalized > "10000"):
        return "invalid"
    return "zero" if normalized == "0" else "positive"


def _short_limit_state(env):
    raw = env.get("AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT", "0")
    if (not isinstance(raw, str) or not raw.isascii() or not raw.isdecimal()
            or len(raw) > 16):
        return "invalid"
    normalized = raw.lstrip("0") or "0"
    if len(normalized) > 5 or (len(normalized) == 5 and normalized > "10000"):
        return "invalid"
    return "zero" if normalized == "0" else "positive"


def _short_window_seconds_state(env):
    raw = env.get("AI_SHORT_WINDOW_SECONDS", "60")
    if (not isinstance(raw, str) or not raw.isascii() or not raw.isdecimal()
            or len(raw) > 16):
        return "invalid"
    normalized = raw.lstrip("0") or "0"
    if (len(normalized) > 4 or (len(normalized) == 4 and normalized > "3600")
            or normalized == "0"):
        return "invalid"
    return "positive"


def _jwks_file_exists(env):
    value = env.get("AUTH_JWKS_PATH", "")
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        return Path(value.strip()).is_file()
    except (OSError, ValueError):
        return False


def _startup_blocker(env, jwks_exists):
    # Settings.from_env parses both provider flags and the shared cap before
    # constructing Settings, so any malformed value prevents API startup.
    if any(_flag(env, name) == "invalid" for name in (
            "AI_PROVIDER_ENABLED", "AI_OUTFIT_RANKING_ENABLED",
            "AI_MEAL_RANKING_ENABLED")):
        return "provider_flag_invalid"
    if _quota_state(env) == "invalid":
        return "daily_request_limit_invalid"
    if _short_limit_state(env) == "invalid":
        return "short_window_request_limit_invalid"
    if _short_window_seconds_state(env) == "invalid":
        return "short_window_seconds_invalid"
    if not _configured(env, "DATABASE_URL"):
        return "database_url_missing"
    for name in ("AUTH_ISSUER", "AUTH_AUDIENCE", "AUTH_JWKS_PATH"):
        if not _configured(env, name):
            return name.lower() + "_missing"
    if not jwks_exists:
        return "trusted_jwks_file_missing"
    # File presence does not establish that the JWKS is valid or usable.
    return None


def _provider_gate(startup_blocker, env, flag_name):
    if startup_blocker:
        return startup_blocker
    enabled = _flag(env, flag_name)
    if enabled == "invalid":
        return "provider_flag_invalid"
    if enabled != "true":
        return "provider_disabled"
    if not _configured(env, "OPENAI_API_KEY"):
        return "server_api_key_missing"
    if not _configured(env, "OPENAI_MODEL"):
        return "server_model_missing"
    quota = _quota_state(env)
    if quota == "invalid":
        return "daily_request_limit_invalid"
    if quota == "zero":
        return "daily_request_limit_is_zero"
    short_limit = _short_limit_state(env)
    if short_limit == "invalid":
        return "short_window_request_limit_invalid"
    if short_limit == "zero":
        return "short_window_request_limit_is_zero"
    if _short_window_seconds_state(env) == "invalid":
        return "short_window_seconds_invalid"
    return None


def build_report(env=None):
    """Return safe readiness facts without exposing values or changing config."""
    env = os.environ if env is None else env
    jwks_exists = _jwks_file_exists(env)
    startup_blocker = _startup_blocker(env, jwks_exists)
    quota = _quota_state(env)
    short_limit = _short_limit_state(env)
    short_seconds = _short_window_seconds_state(env)
    chat_flag = _flag(env, "AI_PROVIDER_ENABLED")
    outfit_flag = _flag(env, "AI_OUTFIT_RANKING_ENABLED")
    meal_flag = _flag(env, "AI_MEAL_RANKING_ENABLED")

    return {
        "tool": "ai-activation-preflight",
        "provider_request_sent": False,
        "configuration_changed": False,
        "activation_ready": False,
        "startup": {
            "database_url_configured": _configured(env, "DATABASE_URL"),
            "issuer_configured": _configured(env, "AUTH_ISSUER"),
            "audience_configured": _configured(env, "AUTH_AUDIENCE"),
            "jwks_path_configured": _configured(env, "AUTH_JWKS_PATH"),
            "jwks_file_exists": jwks_exists,
            "first_startup_blocker": startup_blocker,
            "validation_note": "Presence only; this check does not connect to the database or validate its URL syntax, nor validate the JWKS contents.",
        },
        "chat": {
            "provider_enabled": chat_flag,
            "api_key_configured": _configured(env, "OPENAI_API_KEY"),
            "model_configured": _configured(env, "OPENAI_MODEL"),
            "daily_request_limit": quota,
            "short_window_request_limit": short_limit,
            "short_window_seconds": short_seconds,
            "first_route_config_blocker_after_startup_auth": _provider_gate(startup_blocker, env, "AI_PROVIDER_ENABLED"),
        },
        "outfit_ranking": {
            "provider_enabled": outfit_flag,
            "api_key_configured": _configured(env, "OPENAI_API_KEY"),
            "model_configured": _configured(env, "OPENAI_MODEL"),
            "daily_request_limit": quota,
            "short_window_request_limit": short_limit,
            "short_window_seconds": short_seconds,
            "first_route_config_blocker_after_startup_auth": _provider_gate(startup_blocker, env, "AI_OUTFIT_RANKING_ENABLED"),
        },
        "meal_ranking": {
            "provider_enabled": meal_flag,
            "api_key_configured": _configured(env, "OPENAI_API_KEY"),
            "model_configured": _configured(env, "OPENAI_MODEL"),
            "daily_request_limit": quota,
            "short_window_request_limit": short_limit,
            "short_window_seconds": short_seconds,
            "first_route_config_blocker_after_startup_auth": _provider_gate(startup_blocker, env, "AI_MEAL_RANKING_ENABLED"),
        },
        "manual_release_gates": [
            "A trusted sign-in/session host is not included in this repository; environment presence cannot prove account authentication.",
            "Use a trusted server-side secret store; this check cannot prove how environment values were supplied.",
            "Approve a USD spending budget and configure provider-side usage limits; the per-account request count is not a dollar cap.",
            "Review the shared short-window request cap, any additional distributed abuse controls, quota retention/deletion, and held-out live quality, latency, and cost evidence before traffic.",
        ],
    }


def main():
    print(json.dumps(build_report(), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
