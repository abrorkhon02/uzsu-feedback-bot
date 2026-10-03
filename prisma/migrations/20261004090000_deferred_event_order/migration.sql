-- AlterTable
ALTER TABLE "case_events" ADD COLUMN     "pending_order" INTEGER,
ADD COLUMN     "push_pending" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "superseded" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "seq" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "case_events_push_pending_idx" ON "case_events"("push_pending");

-- CreateIndex
CREATE UNIQUE INDEX "case_events_case_id_pending_order_key" ON "case_events"("case_id", "pending_order");


-- Ordering constraints (hand-written).

-- An event has either a seq or, while it is a pending anonymous submitter
-- action, a pending_order. A row without seq carries no time of day.
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_seq_or_pending_order" CHECK (
    ("seq" IS NOT NULL AND "pending_order" IS NULL)
    OR ("seq" IS NULL AND "pending_order" IS NOT NULL
        AND "delivery_pending"
        AND "kind" IN ('SUBMITTER_ADDITION', 'WITHDRAWN')
        AND "occurred_at" IS NULL)
);

-- Only a withdrawal can be superseded, and a superseded one is settled.
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_superseded_withdrawal" CHECK (
    NOT "superseded" OR ("kind" = 'WITHDRAWN' AND "seq" IS NOT NULL AND NOT "delivery_pending")
);

-- Only status changes and public replies are pushed to a submitter.
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_push_kind" CHECK (
    NOT "push_pending" OR "kind" IN ('STATUS_CHANGE', 'PUBLIC_REPLY')
);

-- The trigger now also requires a full time on a named submitter's actions
-- (so a row without seq, which has no time, always belongs to an anonymous
-- case) and refuses any push for an anonymous case.
CREATE OR REPLACE FUNCTION "case_events_anonymous_date_only"() RETURNS trigger AS $$
DECLARE
    case_is_anonymous BOOLEAN;
BEGIN
    SELECT "anonymous" INTO case_is_anonymous FROM "cases" WHERE "id" = NEW."case_id";
    IF case_is_anonymous IS NULL THEN
        RETURN NEW; -- The foreign key reports a missing case.
    END IF;
    IF NEW."kind" IN ('SUBMITTER_ADDITION', 'WITHDRAWN') THEN
        IF case_is_anonymous AND NEW."occurred_at" IS NOT NULL THEN
            RAISE EXCEPTION 'anonymous submitter events must not store a time of day'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NOT case_is_anonymous AND NEW."occurred_at" IS NULL THEN
            RAISE EXCEPTION 'named submitter events must store a time'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    IF case_is_anonymous AND NEW."push_pending" THEN
        RAISE EXCEPTION 'anonymous cases are never pushed to'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
