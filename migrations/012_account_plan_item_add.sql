-- Append-one-item proposals use the normal immutable proposal/apply/history
-- flow. They are inert until a confirmed apply; snapshots stay owner-scoped.
CREATE FUNCTION lp_valid_item_add_changes(changes jsonb, owner text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    entry jsonb;
    item jsonb;
    start_value text;
    end_value text;
BEGIN
    IF jsonb_typeof(changes) IS DISTINCT FROM 'array'
       OR jsonb_array_length(changes) <> 1 THEN
        RETURN false;
    END IF;
    entry := changes->0;
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object'
       OR NOT (entry ?& ARRAY['before', 'after'])
       OR (entry - 'before' - 'after') <> '{}'::jsonb
       OR entry->'before' IS DISTINCT FROM 'null'::jsonb
       OR jsonb_typeof(entry->'after') IS DISTINCT FROM 'object' THEN
        RETURN false;
    END IF;
    item := entry->'after';
    IF NOT (item ?& ARRAY['id', 'user_id', 'title', 'kind', 'start', 'end',
                           'linked_to', 'fixed', 'outfit_snapshot', 'meal_snapshot'])
       OR (item - 'id' - 'user_id' - 'title' - 'kind' - 'start' - 'end'
           - 'linked_to' - 'fixed' - 'outfit_snapshot' - 'meal_snapshot') <> '{}'::jsonb
       OR jsonb_typeof(item->'id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'user_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'title') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'kind') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'start') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'end') IS DISTINCT FROM 'string'
       OR item->'linked_to' IS DISTINCT FROM 'null'::jsonb
       OR jsonb_typeof(item->'fixed') IS DISTINCT FROM 'boolean'
       OR item->'outfit_snapshot' IS DISTINCT FROM 'null'::jsonb
       OR item->'meal_snapshot' IS DISTINCT FROM 'null'::jsonb
       OR item->>'user_id' <> owner
       OR item->>'id' !~ '^[A-Za-z0-9_-]{1,128}$'
       OR char_length(item->>'title') NOT BETWEEN 1 AND 200
       OR char_length(item->>'kind') NOT BETWEEN 1 AND 32 THEN
        RETURN false;
    END IF;
    start_value := item->>'start';
    end_value := item->>'end';
    IF start_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
       OR end_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
        RETURN false;
    END IF;
    RETURN true;
END;
$$;

CREATE FUNCTION lp_valid_item_add_undo_changes(changes jsonb, owner text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    entry jsonb;
BEGIN
    IF jsonb_typeof(changes) IS DISTINCT FROM 'array'
       OR jsonb_array_length(changes) NOT BETWEEN 1 AND 500 THEN
        RETURN false;
    END IF;
    FOR entry IN SELECT jsonb_array_elements(changes) LOOP
        IF jsonb_typeof(entry) IS DISTINCT FROM 'object'
           OR NOT (entry ?& ARRAY['before', 'after'])
           OR (entry - 'before' - 'after') <> '{}'::jsonb THEN
            RETURN false;
        END IF;
        IF jsonb_typeof(entry->'before') = 'object'
           AND jsonb_typeof(entry->'after') = 'object' THEN
            CONTINUE;
        END IF;
        IF jsonb_array_length(changes) <> 1
           OR jsonb_typeof(entry->'before') IS DISTINCT FROM 'object'
           OR entry->'after' IS DISTINCT FROM 'null'::jsonb THEN
            RETURN false;
        END IF;
        IF NOT lp_valid_item_add_changes(
                jsonb_build_array(jsonb_build_object(
                    'before', 'null'::jsonb, 'after', entry->'before')), owner) THEN
            RETURN false;
        END IF;
    END LOOP;
    RETURN true;
END;
$$;

ALTER TABLE lp_proposals
    DROP CONSTRAINT lp_proposals_proposal_type_check;

ALTER TABLE lp_proposals
    ADD CONSTRAINT lp_proposals_proposal_type_check CHECK (
        proposal_type IN ('move', 'outfit_attachment', 'meal_attachment', 'undo', 'item_add')
        AND (proposal_type <> 'item_add'
             OR lp_valid_item_add_changes(changes, user_id))
        AND (proposal_type <> 'undo'
             OR lp_valid_item_add_undo_changes(changes, user_id))
    );
