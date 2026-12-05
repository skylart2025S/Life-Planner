-- A plan item may carry one immutable-value snapshot from its owner's wardrobe.
-- Existing rows remain NULL and decode as outfit=None.
ALTER TABLE lp_items
    ADD COLUMN outfit_snapshot jsonb;

ALTER TABLE lp_items
    ADD CONSTRAINT lp_items_outfit_snapshot_shape CHECK (
        outfit_snapshot IS NULL OR (
            jsonb_typeof(outfit_snapshot) = 'object'
            AND outfit_snapshot ? 'wardrobe_revision'
            AND outfit_snapshot ? 'occasion'
            AND outfit_snapshot ? 'outfit_id'
            AND outfit_snapshot ? 'name'
            AND outfit_snapshot ? 'items'
            AND jsonb_typeof(outfit_snapshot->'items') = 'array'
            AND CASE WHEN jsonb_typeof(outfit_snapshot->'items') = 'array'
                     THEN jsonb_array_length(outfit_snapshot->'items') BETWEEN 1 AND 5
                     ELSE false END
        )
    );

-- Attach operations use the same immutable proposal/change/receipt/outbox chain
-- as moves. This discriminator prevents an attachment's synthetic history
-- record from being applied as a scheduling proposal.
ALTER TABLE lp_proposals
    ADD COLUMN proposal_type text NOT NULL DEFAULT 'move'
    CHECK (proposal_type IN ('move', 'outfit_attachment'));
