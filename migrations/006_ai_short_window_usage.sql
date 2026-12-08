ALTER TABLE lp_ai_daily_usage
    ADD COLUMN short_window_started_at timestamptz NOT NULL DEFAULT '-infinity',
    ADD COLUMN short_window_request_count integer NOT NULL DEFAULT 0
        CHECK (short_window_request_count >= 0);
