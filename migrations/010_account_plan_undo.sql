-- Account-backed undo is represented as a new immutable proposal/change. The
-- original history remains untouched and the link prevents undoing one source
-- change more than once.
ALTER TABLE lp_proposals
    DROP CONSTRAINT lp_proposals_proposal_type_check;

ALTER TABLE lp_proposals
    ADD CONSTRAINT lp_proposals_proposal_type_check
    CHECK (proposal_type IN ('move', 'outfit_attachment', 'undo'));

CREATE TABLE lp_undo_links (
    user_id text NOT NULL,
    plan_id text NOT NULL,
    source_proposal_id text NOT NULL,
    source_revision bigint NOT NULL CHECK (source_revision > 0),
    undo_proposal_id text NOT NULL,
    undo_revision bigint NOT NULL CHECK (undo_revision > 0),
    PRIMARY KEY (user_id, plan_id, source_proposal_id),
    UNIQUE (user_id, plan_id, undo_proposal_id),
    CHECK (source_proposal_id <> undo_proposal_id),
    FOREIGN KEY (user_id, plan_id, source_proposal_id, source_revision)
        REFERENCES lp_changes (user_id, plan_id, proposal_id, applied_revision),
    FOREIGN KEY (user_id, plan_id, undo_proposal_id, undo_revision)
        REFERENCES lp_changes (user_id, plan_id, proposal_id, applied_revision)
);

CREATE INDEX lp_undo_links_owner_history
    ON lp_undo_links (user_id, plan_id, undo_revision DESC);

CREATE TRIGGER lp_undo_links_immutable BEFORE UPDATE OR DELETE ON lp_undo_links
    FOR EACH ROW EXECUTE FUNCTION lp_reject_history_mutation();
