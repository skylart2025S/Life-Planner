-- Keep API validation and direct database writes aligned. PostgreSQL text cannot
-- represent NUL, so JSON strings containing \u0000 are rejected by jsonb parsing.
CREATE FUNCTION lp_valid_preference_group(profile jsonb, expected_keys text[])
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    field_name text;
    entry jsonb;
    entry_text text;
BEGIN
    IF jsonb_typeof(profile) <> 'object'
       OR NOT (profile ?& expected_keys)
       OR (profile - expected_keys) <> '{}'::jsonb THEN
        RETURN false;
    END IF;
    FOREACH field_name IN ARRAY expected_keys LOOP
        IF jsonb_typeof(profile->field_name) <> 'array'
           OR jsonb_array_length(profile->field_name) > 50 THEN
            RETURN false;
        END IF;
        FOR entry IN SELECT jsonb_array_elements(profile->field_name) LOOP
            IF jsonb_typeof(entry) <> 'string' THEN
                RETURN false;
            END IF;
            entry_text := entry #>> '{}';
            IF char_length(entry_text) NOT BETWEEN 1 AND 100
               OR entry_text !~ '[^[:space:]]' THEN
                RETURN false;
            END IF;
        END LOOP;
    END LOOP;
    RETURN true;
END;
$$;

CREATE TABLE lp_account_preferences (
    user_id text PRIMARY KEY CHECK (length(user_id) > 0),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    meal jsonb NOT NULL DEFAULT '{"dietary_restrictions": [], "allergies": [], "avoided_ingredients": [], "preferred_cuisines": []}'::jsonb,
    wardrobe jsonb NOT NULL DEFAULT '{"preferred_colors": [], "preferred_styles": []}'::jsonb,
    CHECK (lp_valid_preference_group(meal,
        ARRAY['dietary_restrictions', 'allergies', 'avoided_ingredients', 'preferred_cuisines'])),
    CHECK (lp_valid_preference_group(wardrobe,
        ARRAY['preferred_colors', 'preferred_styles']))
);
