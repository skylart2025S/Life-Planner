-- Account-private, explicit weekly routine definitions. This stores rules only;
-- generated calendar instances, outfit snapshots and external sync are excluded.
CREATE FUNCTION lp_valid_account_weekly_routines(routines jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    item jsonb;
    rule jsonb;
    child jsonb;
    identifier text;
    title_text text;
    start_text text;
    end_text text;
    local_date date;
    start_date date;
    end_date date;
    generated_count integer;
    weekdays jsonb;
    weekday_value integer;
    weekday_values integer[];
    seen_ids text[] := ARRAY[]::text[];
    seen_dates text[];
BEGIN
    IF jsonb_typeof(routines) <> 'array'
       OR jsonb_array_length(routines) > 100 THEN
        RETURN false;
    END IF;

    FOR item IN SELECT jsonb_array_elements(routines) LOOP
        IF jsonb_typeof(item) <> 'object'
           OR NOT (item ?& ARRAY['rule', 'paused', 'skippedDates', 'choices'])
           OR (item - 'rule' - 'paused' - 'skippedDates' - 'choices') <> '{}'::jsonb
           OR jsonb_typeof(item->'rule') <> 'object'
           OR jsonb_typeof(item->'paused') <> 'boolean'
           OR jsonb_typeof(item->'skippedDates') <> 'array'
           OR jsonb_array_length(item->'skippedDates') > 366
           OR jsonb_typeof(item->'choices') <> 'array'
           OR jsonb_array_length(item->'choices') > 366 THEN
            RETURN false;
        END IF;

        rule := item->'rule';
        IF NOT (rule ?& ARRAY['id', 'title', 'kind', 'timeZone', 'startDate', 'endDate',
                              'localStartTime', 'durationMinutes', 'weekdays'])
           OR (rule - 'id' - 'title' - 'kind' - 'timeZone' - 'startDate' - 'endDate'
               - 'localStartTime' - 'durationMinutes' - 'weekdays') <> '{}'::jsonb
           OR jsonb_typeof(rule->'id') <> 'string'
           OR jsonb_typeof(rule->'title') <> 'string'
           OR jsonb_typeof(rule->'kind') <> 'string'
           OR jsonb_typeof(rule->'timeZone') <> 'string'
           OR jsonb_typeof(rule->'startDate') <> 'string'
           OR jsonb_typeof(rule->'endDate') <> 'string'
           OR jsonb_typeof(rule->'localStartTime') <> 'string'
           OR jsonb_typeof(rule->'durationMinutes') <> 'number'
           OR jsonb_typeof(rule->'weekdays') <> 'array' THEN
            RETURN false;
        END IF;

        identifier := rule->>'id';
        title_text := rule->>'title';
        start_text := rule->>'startDate';
        end_text := rule->>'endDate';
        IF identifier !~ '^[A-Za-z0-9-]{1,64}$'
           OR identifier COLLATE "C" = ANY(seen_ids)
           OR char_length(title_text) NOT BETWEEN 1 AND 200
           OR btrim(title_text) <> title_text
           OR title_text ~ '[[:cntrl:]]'
           OR title_text !~ '[^[:space:]]'
           OR rule->>'kind' NOT IN ('workout', 'study', 'meal', 'clothing', 'personal')
           OR char_length(rule->>'timeZone') NOT BETWEEN 1 AND 128
           OR NOT ((rule->>'timeZone') = 'UTC' OR (rule->>'timeZone') LIKE '%/%')
           OR start_text !~ '^\d{4}-\d{2}-\d{2}$'
           OR end_text !~ '^\d{4}-\d{2}-\d{2}$'
           OR rule->>'localStartTime' !~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'
           OR rule->>'durationMinutes' !~ '^[0-9]+$'
           OR (rule->>'durationMinutes')::integer NOT BETWEEN 1 AND 1440
           OR jsonb_array_length(rule->'weekdays') NOT BETWEEN 1 AND 7 THEN
            RETURN false;
        END IF;
        BEGIN
            start_date := start_text::date;
            end_date := end_text::date;
        EXCEPTION WHEN OTHERS THEN
            RETURN false;
        END;
        IF to_char(start_date, 'YYYY-MM-DD') <> start_text
           OR to_char(end_date, 'YYYY-MM-DD') <> end_text
           OR extract(year FROM start_date) NOT BETWEEN 2000 AND 2100
           OR extract(year FROM end_date) NOT BETWEEN 2000 AND 2100
           OR end_date < start_date OR end_date - start_date > 365 THEN
            RETURN false;
        END IF;

        weekdays := rule->'weekdays';
        weekday_values := ARRAY[]::integer[];
        FOR child IN SELECT jsonb_array_elements(weekdays) LOOP
            IF jsonb_typeof(child) <> 'number' OR child::text !~ '^[0-6]$' THEN
                RETURN false;
            END IF;
            weekday_value := (child::text)::integer;
            IF weekday_value = ANY(weekday_values) THEN
                RETURN false;
            END IF;
            weekday_values := array_append(weekday_values, weekday_value);
        END LOOP;

        seen_dates := ARRAY[]::text[];
        FOR child IN SELECT jsonb_array_elements(item->'skippedDates') LOOP
            IF jsonb_typeof(child) <> 'string' OR child #>> '{}' !~ '^\d{4}-\d{2}-\d{2}$' THEN
                RETURN false;
            END IF;
            start_text := child #>> '{}';
            BEGIN
                local_date := start_text::date;
            EXCEPTION WHEN OTHERS THEN
                RETURN false;
            END;
            IF to_char(local_date, 'YYYY-MM-DD') <> start_text
               OR local_date < start_date OR local_date > end_date
               OR NOT (extract(dow FROM local_date)::integer = ANY(weekday_values))
               OR start_text COLLATE "C" = ANY(seen_dates) THEN
                RETURN false;
            END IF;
            seen_dates := array_append(seen_dates, start_text);
        END LOOP;

        -- Match the v1 browser recurrence domain's 256 generated-occurrence
        -- limit for active rules. Paused rules are exempt during device state
        -- validation and are retained here for round-trip compatibility.
        IF NOT (item->>'paused')::boolean THEN
            generated_count := 0;
            local_date := start_date;
            WHILE local_date <= end_date LOOP
                IF extract(dow FROM local_date)::integer = ANY(weekday_values)
                   AND NOT (to_char(local_date, 'YYYY-MM-DD') = ANY(seen_dates)) THEN
                    generated_count := generated_count + 1;
                    IF generated_count > 256 THEN
                        RETURN false;
                    END IF;
                END IF;
                local_date := local_date + 1;
            END LOOP;
        END IF;

        seen_dates := ARRAY[]::text[];
        FOR child IN SELECT jsonb_array_elements(item->'choices') LOOP
            IF jsonb_typeof(child) <> 'object'
               OR NOT (child ?& ARRAY['date', 'instant'])
               OR (child - 'date' - 'instant') <> '{}'::jsonb
               OR jsonb_typeof(child->'date') <> 'string'
               OR jsonb_typeof(child->'instant') <> 'string'
               OR child->>'date' !~ '^\d{4}-\d{2}-\d{2}$'
               OR child->>'instant' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' THEN
                RETURN false;
            END IF;
            start_text := child->>'date';
            BEGIN
                local_date := start_text::date;
            EXCEPTION WHEN OTHERS THEN
                RETURN false;
            END;
            IF to_char(local_date, 'YYYY-MM-DD') <> start_text
               OR local_date < start_date OR local_date > end_date
               OR NOT (extract(dow FROM local_date)::integer = ANY(weekday_values))
               OR start_text COLLATE "C" = ANY(seen_dates) THEN
                RETURN false;
            END IF;
            seen_dates := array_append(seen_dates, start_text);
        END LOOP;
        seen_ids := array_append(seen_ids, identifier);
    END LOOP;
    RETURN true;
EXCEPTION WHEN OTHERS THEN
    RETURN false;
END;
$$;

CREATE TABLE lp_account_weekly_routines (
    user_id text PRIMARY KEY CHECK (length(user_id) > 0),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    routines jsonb NOT NULL DEFAULT '[]'::jsonb,
    CHECK (lp_valid_account_weekly_routines(routines)),
    CHECK (octet_length(routines::text) <= 500000)
);
