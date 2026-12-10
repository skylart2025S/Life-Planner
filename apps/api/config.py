"""Trusted startup configuration; no request may override these values."""

from dataclasses import dataclass, field
import os

from psycopg.conninfo import conninfo_to_dict, make_conninfo


@dataclass(frozen=True)
class Settings:
    database_url: str
    issuer: str
    audience: str
    jwks_path: str
    ai_provider_enabled: bool = False
    ai_outfit_ranking_enabled: bool = False
    ai_meal_ranking_enabled: bool = False
    ai_daily_request_limit_per_account: int = 0
    ai_short_window_request_limit_per_account: int = 0
    ai_short_window_seconds: int = 60
    openai_api_key: str = field(default="", repr=False)
    openai_model: str = ""

    def __post_init__(self):
        for name in ("database_url", "issuer", "audience", "jwks_path"):
            value = getattr(self, name)
            if not isinstance(value, str) or not value.strip() or value != value.strip():
                raise ValueError(f"Missing or invalid configuration: {name}")
        # Validate syntax without connecting or including secrets in errors.
        try:
            conninfo_to_dict(self.database_url)
        except Exception:
            raise ValueError("Invalid database configuration") from None
        if (type(self.ai_provider_enabled) is not bool
                or type(self.ai_outfit_ranking_enabled) is not bool
                or type(self.ai_meal_ranking_enabled) is not bool):
            raise ValueError("Invalid AI provider configuration")
        if (type(self.ai_daily_request_limit_per_account) is not int
                or not 0 <= self.ai_daily_request_limit_per_account <= 10000):
            raise ValueError("Invalid AI quota configuration")
        if (type(self.ai_short_window_request_limit_per_account) is not int
                or not 0 <= self.ai_short_window_request_limit_per_account <= 10000
                or type(self.ai_short_window_seconds) is not int
                or not 1 <= self.ai_short_window_seconds <= 3600):
            raise ValueError("Invalid AI burst limit configuration")
        if type(self.openai_api_key) is not str or type(self.openai_model) is not str:
            raise ValueError("Invalid AI provider configuration")
        if ((self.ai_provider_enabled or self.ai_outfit_ranking_enabled
             or self.ai_meal_ranking_enabled)
                and (not self.openai_api_key.strip() or not self.openai_model.strip())):
            raise ValueError("Invalid AI provider configuration")

    def __repr__(self):
        # Database URLs and AI keys are credentials; never expose their values.
        return ("Settings(database_url=<redacted>, issuer=<configured>, "
                "audience=<configured>, jwks_path=<configured>, "
                f"ai_provider_enabled={self.ai_provider_enabled!r}, "
                f"ai_outfit_ranking_enabled={self.ai_outfit_ranking_enabled!r}, "
                f"ai_meal_ranking_enabled={self.ai_meal_ranking_enabled!r}, "
                f"ai_daily_request_limit_per_account={self.ai_daily_request_limit_per_account!r}, "
                f"ai_short_window_request_limit_per_account={self.ai_short_window_request_limit_per_account!r}, "
                f"ai_short_window_seconds={self.ai_short_window_seconds!r}, "
                f"openai_api_key={'<configured>' if self.openai_api_key else '<unset>'}, "
                f"openai_model={'<configured>' if self.openai_model else '<unset>'})")

    def service_dsn(self) -> str:
        options = conninfo_to_dict(self.database_url).get("options", "")
        return make_conninfo(self.database_url, connect_timeout=5,
                             options=f"{options} -c lock_timeout=2000 -c statement_timeout=5000".strip())

    @classmethod
    def from_env(cls):
        enabled = os.environ.get("AI_PROVIDER_ENABLED", "false").strip().lower()
        if enabled not in ("true", "false"):
            raise ValueError("Invalid AI provider configuration")
        outfit_enabled = os.environ.get("AI_OUTFIT_RANKING_ENABLED", "false").strip().lower()
        if outfit_enabled not in ("true", "false"):
            raise ValueError("Invalid AI provider configuration")
        meal_enabled = os.environ.get("AI_MEAL_RANKING_ENABLED", "false").strip().lower()
        if meal_enabled not in ("true", "false"):
            raise ValueError("Invalid AI provider configuration")
        raw_limit = os.environ.get("AI_DAILY_REQUEST_LIMIT_PER_ACCOUNT", "0")
        # Bound conversion even when an operator supplies many leading zeroes.
        if (not raw_limit.isascii() or not raw_limit.isdecimal()
                or len(raw_limit) > 16):
            raise ValueError("Invalid AI quota configuration")
        daily_limit = int(raw_limit)
        if daily_limit > 10000:
            raise ValueError("Invalid AI quota configuration")
        raw_short_limit = os.environ.get("AI_SHORT_WINDOW_REQUEST_LIMIT_PER_ACCOUNT", "0")
        raw_short_seconds = os.environ.get("AI_SHORT_WINDOW_SECONDS", "60")
        if (not raw_short_limit.isascii() or not raw_short_limit.isdecimal()
                or len(raw_short_limit) > 16
                or int(raw_short_limit) > 10000):
            raise ValueError("Invalid AI burst limit configuration")
        if (not raw_short_seconds.isascii() or not raw_short_seconds.isdecimal()
                or len(raw_short_seconds) > 16
                or not 1 <= int(raw_short_seconds) <= 3600):
            raise ValueError("Invalid AI burst window configuration")
        return cls(database_url=os.environ.get("DATABASE_URL", ""),
                   issuer=os.environ.get("AUTH_ISSUER", ""),
                   audience=os.environ.get("AUTH_AUDIENCE", ""),
                   jwks_path=os.environ.get("AUTH_JWKS_PATH", ""),
                   ai_provider_enabled=(enabled == "true"),
                   ai_outfit_ranking_enabled=(outfit_enabled == "true"),
                   ai_meal_ranking_enabled=(meal_enabled == "true"),
                   ai_daily_request_limit_per_account=daily_limit,
                   ai_short_window_request_limit_per_account=int(raw_short_limit),
                   ai_short_window_seconds=int(raw_short_seconds),
                   openai_api_key=os.environ.get("OPENAI_API_KEY", ""),
                   openai_model=os.environ.get("OPENAI_MODEL", ""))
