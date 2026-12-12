-- Account plan meals copy explicitly entered recipe facts at the time of
-- confirmation. These facts are not independently verified or allergy-safe.
CREATE FUNCTION lp_valid_meal_snapshot(snapshot jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    ingredient jsonb;
    tag jsonb;
    ingredient_id text;
    ingredient_name text;
    normalized_name text;
    tag_value text;
    normalized_tag text;
    ingredient_ids text[] := ARRAY[]::text[];
    ingredient_names text[] := ARRAY[]::text[];
    dietary_tags text[] := ARRAY[]::text[];
BEGIN
    IF jsonb_typeof(snapshot) <> 'object'
       OR NOT (snapshot ?& ARRAY['recipe_id', 'recipe_revision', 'recipe_source_revision',
                                  'name', 'ingredients', 'cuisine', 'dietary_tags'])
       OR (snapshot - 'recipe_id' - 'recipe_revision' - 'recipe_source_revision'
           - 'name' - 'ingredients' - 'cuisine' - 'dietary_tags') <> '{}'::jsonb
       OR jsonb_typeof(snapshot->'recipe_id') <> 'string'
       OR jsonb_typeof(snapshot->'recipe_revision') <> 'number'
       OR jsonb_typeof(snapshot->'recipe_source_revision') <> 'number'
       OR jsonb_typeof(snapshot->'name') <> 'string'
       OR jsonb_typeof(snapshot->'ingredients') <> 'array'
       OR jsonb_typeof(snapshot->'dietary_tags') <> 'array' THEN
        RETURN false;
    END IF;

    IF snapshot->>'recipe_id' !~ '^[A-Za-z0-9_-]{1,64}$'
       OR snapshot->>'recipe_revision' !~ '^(0|[1-9][0-9]*)$'
       OR length(snapshot->>'recipe_revision') > 19
       OR snapshot->>'recipe_source_revision' !~ '^(0|[1-9][0-9]*)$'
       OR length(snapshot->>'recipe_source_revision') > 19
       OR char_length(snapshot->>'name') NOT BETWEEN 1 AND 120
       OR btrim(snapshot->>'name') <> snapshot->>'name'
       OR (snapshot->>'name') ~ '[[:cntrl:]]'
       OR (snapshot->>'name') !~ '[^[:space:]]'
       OR jsonb_array_length(snapshot->'ingredients') NOT BETWEEN 1 AND 50
       OR jsonb_array_length(snapshot->'dietary_tags') > 50 THEN
        RETURN false;
    END IF;
    IF (snapshot->>'recipe_revision')::numeric > 9223372036854775807
       OR (snapshot->>'recipe_source_revision')::numeric > 9223372036854775807 THEN
        RETURN false;
    END IF;

    IF jsonb_typeof(snapshot->'cuisine') <> 'null'
       AND (jsonb_typeof(snapshot->'cuisine') <> 'string'
            OR char_length(snapshot->>'cuisine') NOT BETWEEN 1 AND 80
            OR btrim(snapshot->>'cuisine') <> snapshot->>'cuisine'
            OR (snapshot->>'cuisine') ~ '[[:cntrl:]]'
            OR (snapshot->>'cuisine') !~ '[^[:space:]]') THEN
        RETURN false;
    END IF;

    FOR ingredient IN SELECT jsonb_array_elements(snapshot->'ingredients') LOOP
        IF jsonb_typeof(ingredient) <> 'object'
           OR NOT (ingredient ?& ARRAY['id', 'name'])
           OR (ingredient - 'id' - 'name') <> '{}'::jsonb
           OR jsonb_typeof(ingredient->'id') <> 'string'
           OR jsonb_typeof(ingredient->'name') <> 'string' THEN
            RETURN false;
        END IF;
        ingredient_id := ingredient->>'id';
        ingredient_name := ingredient->>'name';
        normalized_name := lower(regexp_replace(ingredient_name, ' +', ' ', 'g') COLLATE "C");
        IF ingredient_id !~ '^[A-Za-z0-9_-]{1,64}$'
           OR char_length(ingredient_name) NOT BETWEEN 1 AND 100
           OR btrim(ingredient_name) <> ingredient_name
           OR ingredient_name ~ '[[:cntrl:]]'
           OR ingredient_name !~ '[^[:space:]]'
           OR ingredient_id COLLATE "C" = ANY(ingredient_ids)
           OR normalized_name COLLATE "C" = ANY(ingredient_names) THEN
            RETURN false;
        END IF;
        ingredient_ids := array_append(ingredient_ids, ingredient_id);
        ingredient_names := array_append(ingredient_names, normalized_name);
    END LOOP;

    FOR tag IN SELECT jsonb_array_elements(snapshot->'dietary_tags') LOOP
        IF jsonb_typeof(tag) <> 'string' THEN
            RETURN false;
        END IF;
        tag_value := tag#>>'{}';
        normalized_tag := lower(regexp_replace(tag_value, ' +', ' ', 'g') COLLATE "C");
        IF char_length(tag_value) NOT BETWEEN 1 AND 100
           OR btrim(tag_value) <> tag_value
           OR tag_value ~ '[[:cntrl:]]'
           OR tag_value !~ '[^[:space:]]'
           OR normalized_tag COLLATE "C" = ANY(dietary_tags) THEN
            RETURN false;
        END IF;
        dietary_tags := array_append(dietary_tags, normalized_tag);
    END LOOP;
    RETURN true;
END;
$$;

ALTER TABLE lp_items
    ADD COLUMN meal_snapshot jsonb;

ALTER TABLE lp_items
    ADD CONSTRAINT lp_items_meal_snapshot_shape CHECK (
        meal_snapshot IS NULL OR (kind = 'meal' AND lp_valid_meal_snapshot(meal_snapshot))
    );

ALTER TABLE lp_proposals
    DROP CONSTRAINT lp_proposals_proposal_type_check;

ALTER TABLE lp_proposals
    ADD CONSTRAINT lp_proposals_proposal_type_check
    CHECK (proposal_type IN ('move', 'outfit_attachment', 'meal_attachment', 'undo'));
