-- Explicit user-entered outfit-style tags are account-private wardrobe data.
-- Existing rows remain untagged; no style inference or provider sharing occurs.
-- The database enforces JSON shape, bounds, text safety, and duplicate values
-- under PostgreSQL lower(). The API/storage boundary additionally enforces
-- Unicode casefold uniqueness (Python casefold is stronger than lower(); for
-- example, it treats "ß" and "SS" as equivalent). Direct SQL is not an
-- application write path, and reads reject values that fail that full check.
CREATE FUNCTION lp_valid_wardrobe_style_tags(tags jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    entry jsonb;
    tag_text text;
    seen text[] := ARRAY[]::text[];
BEGIN
    IF jsonb_typeof(tags) <> 'array' OR jsonb_array_length(tags) > 10 THEN
        RETURN false;
    END IF;
    FOR entry IN SELECT jsonb_array_elements(tags) LOOP
        IF jsonb_typeof(entry) <> 'string' THEN
            RETURN false;
        END IF;
        tag_text := entry #>> '{}';
        IF char_length(tag_text) NOT BETWEEN 1 AND 40
           OR tag_text <> btrim(tag_text)
           OR tag_text ~ '[[:cntrl:]]'
           OR tag_text !~ '[^[:space:]]'
           OR lower(tag_text) = ANY(seen) THEN
            RETURN false;
        END IF;
        seen := array_append(seen, lower(tag_text));
    END LOOP;
    RETURN true;
END;
$$;

ALTER TABLE lp_wardrobe_garments
    ADD COLUMN style_tags jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (lp_valid_wardrobe_style_tags(style_tags));
