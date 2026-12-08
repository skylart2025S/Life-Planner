CREATE INDEX lp_ai_daily_usage_cleanup_idx
    ON lp_ai_daily_usage (usage_date, user_id);
