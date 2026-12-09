-- Owner-entered account recipes. The facts remain explicitly unverified: this
-- table stores user text and never represents nutrition/allergy certification.
CREATE FUNCTION lp_valid_account_recipes(recipes jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    recipe jsonb;
    ingredient jsonb;
    tag jsonb;
    recipe_id text;
    recipe_name text;
    ingredient_id text;
    ingredient_name text;
    normalized_name text;
    cuisine jsonb;
    tag_value text;
    normalized_tag text;
    recipe_ids text[] := ARRAY[]::text[];
    catalog_ids text[] := ARRAY[]::text[];
    catalog_names text[] := ARRAY[]::text[];
    current_ids text[];
    current_names text[];
    tag_names text[];
    catalog_position integer;
    name_position integer;
    tag_count integer;
BEGIN
    IF jsonb_typeof(recipes) <> 'array' THEN
        RETURN false;
    END IF;
    IF jsonb_array_length(recipes) > 100 THEN
        RETURN false;
    END IF;

    FOR recipe IN SELECT jsonb_array_elements(recipes) LOOP
        IF jsonb_typeof(recipe) <> 'object'
           OR NOT (recipe ?& ARRAY['id', 'name', 'ingredients', 'cuisine', 'dietary_tags'])
           OR (recipe - 'id' - 'name' - 'ingredients' - 'cuisine' - 'dietary_tags') <> '{}'::jsonb
           OR jsonb_typeof(recipe->'id') <> 'string'
           OR jsonb_typeof(recipe->'name') <> 'string'
           OR jsonb_typeof(recipe->'ingredients') <> 'array'
           OR jsonb_typeof(recipe->'dietary_tags') <> 'array' THEN
            RETURN false;
        END IF;
        recipe_id := recipe->>'id';
        recipe_name := recipe->>'name';
        cuisine := recipe->'cuisine';
        IF recipe_id !~ '^[A-Za-z0-9_-]{1,64}$'
           OR recipe_id COLLATE "C" = ANY(recipe_ids)
           OR char_length(recipe_name) NOT BETWEEN 1 AND 120
           OR btrim(recipe_name) <> recipe_name
           OR recipe_name ~ '[[:cntrl:]]'
           OR recipe_name !~ '[^ ]'
           OR (jsonb_typeof(cuisine) <> 'null' AND
               (jsonb_typeof(cuisine) <> 'string'
                OR char_length(recipe->>'cuisine') NOT BETWEEN 1 AND 80
                OR btrim(recipe->>'cuisine') <> recipe->>'cuisine'
                OR (recipe->>'cuisine') ~ '[[:cntrl:]]'
                OR (recipe->>'cuisine') !~ '[^ ]')) THEN
            RETURN false;
        END IF;
        recipe_ids := array_append(recipe_ids, recipe_id);

        IF jsonb_array_length(recipe->'ingredients') NOT BETWEEN 1 AND 50
           OR jsonb_array_length(recipe->'dietary_tags') > 50 THEN
            RETURN false;
        END IF;
        current_ids := ARRAY[]::text[];
        current_names := ARRAY[]::text[];
        FOR ingredient IN SELECT jsonb_array_elements(recipe->'ingredients') LOOP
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
               OR ingredient_id COLLATE "C" = ANY(current_ids)
               OR char_length(ingredient_name) NOT BETWEEN 1 AND 100
               OR btrim(ingredient_name) <> ingredient_name
               OR ingredient_name ~ '[[:cntrl:]]'
               OR ingredient_name !~ '[^ ]'
               OR normalized_name COLLATE "C" = ANY(current_names) THEN
                RETURN false;
            END IF;
            current_ids := array_append(current_ids, ingredient_id);
            current_names := array_append(current_names, normalized_name);

            catalog_position := array_position(catalog_ids, ingredient_id COLLATE "C");
            name_position := array_position(catalog_names, normalized_name COLLATE "C");
            IF catalog_position IS NOT NULL THEN
                -- IDs are stable source facts and cannot be renamed silently.
                IF catalog_names[catalog_position] COLLATE "C" <> normalized_name COLLATE "C" THEN
                    RETURN false;
                END IF;
            ELSIF name_position IS NOT NULL THEN
                -- One normalized name must not point at different IDs.
                IF catalog_ids[name_position] COLLATE "C" <> ingredient_id COLLATE "C" THEN
                    RETURN false;
                END IF;
            ELSE
                catalog_ids := array_append(catalog_ids, ingredient_id);
                catalog_names := array_append(catalog_names, normalized_name);
                IF cardinality(catalog_ids) > 500 THEN
                    RETURN false;
                END IF;
            END IF;
        END LOOP;

        tag_names := ARRAY[]::text[];
        FOR tag IN SELECT jsonb_array_elements(recipe->'dietary_tags') LOOP
            IF jsonb_typeof(tag) <> 'string' THEN
                RETURN false;
            END IF;
            tag_value := tag#>>'{}';
            normalized_tag := lower(regexp_replace(tag_value, ' +', ' ', 'g') COLLATE "C");
            IF char_length(tag_value) NOT BETWEEN 1 AND 100
               OR btrim(tag_value) <> tag_value
               OR tag_value ~ '[[:cntrl:]]'
               OR tag_value !~ '[^ ]'
               OR normalized_tag COLLATE "C" = ANY(tag_names) THEN
                RETURN false;
            END IF;
            tag_names := array_append(tag_names, normalized_tag);
        END LOOP;
    END LOOP;
    RETURN true;
END;
$$;

CREATE TABLE lp_account_recipes (
    user_id text PRIMARY KEY CHECK (length(user_id) > 0),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    recipes jsonb NOT NULL DEFAULT '[]'::jsonb,
    CHECK (lp_valid_account_recipes(recipes))
);
