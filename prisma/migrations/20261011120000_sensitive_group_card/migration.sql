-- The card of a confidential case (route "sensitive") in the forum topic of
-- the confidential group. Additive: existing copies keep their kind, and a
-- sensitive case may hold DM_CARD copies, a SENSITIVE_CARD copy, or both.
-- The new enum value is compared as text below, so these statements also
-- apply inside one transaction, where a new value cannot be used yet.

-- AlterEnum
ALTER TYPE "CardKind" ADD VALUE IF NOT EXISTS 'SENSITIVE_CARD';

-- A group copy (team or confidential group) goes to a group (negative id);
-- a DM copy to a private chat (positive id, no topic).
ALTER TABLE "case_cards" DROP CONSTRAINT "case_cards_chat_matches_kind";
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_chat_matches_kind" CHECK (
    ("kind"::text = 'DM_CARD' AND "chat_id" > 0 AND "thread_id" IS NULL)
    OR ("kind"::text IN ('TEAM_CARD', 'SENSITIVE_CARD') AND "chat_id" < 0)
);

-- Only the copies the route calls for, and only after the case has been
-- released to reviewers:
--   team route:      TEAM_CARD
--   sensitive route: SENSITIVE_CARD and DM_CARD; nothing reaches the team chat
--   global route:    DM_CARD only
CREATE OR REPLACE FUNCTION "case_cards_match_route"() RETURNS trigger AS $$
DECLARE
    case_route VARCHAR;
    case_pending BOOLEAN;
BEGIN
    SELECT "route_key", "delivery_pending" INTO case_route, case_pending
    FROM "cases" WHERE "id" = NEW."case_id";
    IF case_route IS NULL THEN
        RETURN NEW; -- The foreign key reports a missing case.
    END IF;
    IF case_pending THEN
        RAISE EXCEPTION 'a case gets copies only once released to reviewers'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (
        (NEW."kind"::text = 'TEAM_CARD' AND case_route = 'team')
        OR (NEW."kind"::text = 'SENSITIVE_CARD' AND case_route = 'sensitive')
        OR (NEW."kind"::text = 'DM_CARD' AND case_route IN ('sensitive', 'global'))
    ) THEN
        RAISE EXCEPTION 'card copy kind not allowed for this route'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
