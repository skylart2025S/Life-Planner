CREATE TABLE lp_ai_daily_usage (
    user_id text NOT NULL CHECK (length(user_id) > 0),
    usage_date date NOT NULL,
    request_count integer NOT NULL CHECK (request_count > 0),
    PRIMARY KEY (user_id, usage_date)
);
