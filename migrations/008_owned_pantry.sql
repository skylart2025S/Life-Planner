-- Owner-scoped explicit pantry facts. PostgreSQL text/jsonb cannot contain NUL
-- or invalid UTF-8; API validation additionally rejects Unicode control and
-- surrogate code points. PG16's C-locale lower() is a conservative ASCII-only
-- guard, not full Unicode case-folding; API writes use Python casefold and
-- storage reads revalidate direct database writes.
CREATE FUNCTION lp_valid_pantry_snapshot(ingredients jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    entry jsonb;
    identifier text;
    ingredient_name text;
    normalized_name text;
    seen_ids text[] := ARRAY[]::text[];
    seen_names text[] := ARRAY[]::text[];
BEGIN
    IF jsonb_typeof(ingredients) <> 'array' THEN
        RETURN false;
    END IF;
    IF jsonb_array_length(ingredients) > 50 THEN
        RETURN false;
    END IF;

    FOR entry IN SELECT jsonb_array_elements(ingredients) LOOP
        IF jsonb_typeof(entry) <> 'object' THEN
            RETURN false;
        END IF;
        IF NOT (entry ?& ARRAY['id', 'name'])
           OR (entry - 'id' - 'name') <> '{}'::jsonb THEN
            RETURN false;
        END IF;
        IF jsonb_typeof(entry->'id') <> 'string'
           OR jsonb_typeof(entry->'name') <> 'string' THEN
            RETURN false;
        END IF;

        identifier := entry->>'id';
        ingredient_name := entry->>'name';
        IF identifier !~ '^[A-Za-z0-9_-]{1,64}$'
           OR char_length(ingredient_name) NOT BETWEEN 1 AND 100
           OR ingredient_name ~ '[[:cntrl:]]'
           OR ingredient_name ~ '^ | $'
           OR ingredient_name !~ '[^ ]' THEN
            RETURN false;
        END IF;

        -- Collapse ASCII spaces and lowercase under C collation, a deliberate
        -- subset of API casefold(). It cannot reject API-valid Unicode names.
        normalized_name := lower(
            regexp_replace(ingredient_name, ' +', ' ', 'g') COLLATE "C");
        IF identifier COLLATE "C" = ANY(seen_ids)
           OR normalized_name COLLATE "C" = ANY(seen_names) THEN
            RETURN false;
        END IF;
        seen_ids := array_append(seen_ids, identifier);
        seen_names := array_append(seen_names, normalized_name);
    END LOOP;
    RETURN true;
END;
$$;

CREATE TABLE lp_account_pantry (
    user_id text PRIMARY KEY CHECK (length(user_id) > 0),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    ingredients jsonb NOT NULL DEFAULT '[]'::jsonb,
    CHECK (lp_valid_pantry_snapshot(ingredients))
);
