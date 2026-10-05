-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CaseType" AS ENUM ('IDEA', 'FEEDBACK', 'PERSON', 'COMPLIANCE');

-- CreateEnum
CREATE TYPE "CaseStatus" AS ENUM ('RECEIVED', 'SEEN', 'IN_PROGRESS', 'IMPLEMENTED', 'DECLINED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "Sentiment" AS ENUM ('POSITIVE', 'NEGATIVE');

-- CreateEnum
CREATE TYPE "CaseEventKind" AS ENUM ('STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE', 'SUBMITTER_ADDITION', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "CardKind" AS ENUM ('TEAM_CARD', 'DM_CARD');

-- CreateTable
CREATE TABLE "cases" (
    "id" UUID NOT NULL,
    "reference" VARCHAR(16) NOT NULL,
    "access_key_hash" CHAR(64) NOT NULL,
    "anonymous" BOOLEAN NOT NULL,
    "type" "CaseType" NOT NULL,
    "department" VARCHAR(32),
    "region" VARCHAR(64),
    "sentiment" "Sentiment",
    "status" "CaseStatus" NOT NULL DEFAULT 'RECEIVED',
    "body" TEXT NOT NULL,
    "solution" TEXT,
    "route_key" VARCHAR(16) NOT NULL,
    "submitted_on" DATE NOT NULL,
    "submitted_at" TIMESTAMPTZ(3),
    "closed_on" DATE,
    "delivery_pending" BOOLEAN NOT NULL DEFAULT false,
    "event_seq" INTEGER NOT NULL DEFAULT 0,
    "submitter_id" UUID,

    CONSTRAINT "cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "submitters" (
    "id" UUID NOT NULL,
    "telegram_user_id" BIGINT NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "username" VARCHAR(64),
    "display_name" VARCHAR(256) NOT NULL,

    CONSTRAINT "submitters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "case_events" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "seq" INTEGER,
    "pending_order" INTEGER,
    "kind" "CaseEventKind" NOT NULL,
    "text" TEXT,
    "from_status" "CaseStatus",
    "to_status" "CaseStatus",
    "actor_reviewer_id" BIGINT,
    "occurred_on" DATE NOT NULL,
    "occurred_at" TIMESTAMPTZ(3),
    "delivery_pending" BOOLEAN NOT NULL DEFAULT false,
    "superseded" BOOLEAN NOT NULL DEFAULT false,
    "push_pending" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "case_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "case_cards" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "kind" "CardKind" NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "thread_id" INTEGER,
    "message_id" INTEGER,
    "delivery_pending" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "case_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "case_card_notices" (
    "id" UUID NOT NULL,
    "card_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "actor_name" VARCHAR(64),
    "delivery_pending" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "case_card_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cases_reference_key" ON "cases"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "cases_access_key_hash_key" ON "cases"("access_key_hash");

-- CreateIndex
CREATE UNIQUE INDEX "cases_submitter_id_key" ON "cases"("submitter_id");

-- CreateIndex
CREATE INDEX "cases_closed_on_idx" ON "cases"("closed_on");

-- CreateIndex
CREATE INDEX "cases_delivery_pending_idx" ON "cases"("delivery_pending");

-- CreateIndex
CREATE INDEX "case_events_delivery_pending_idx" ON "case_events"("delivery_pending");

-- CreateIndex
CREATE INDEX "case_events_push_pending_idx" ON "case_events"("push_pending");

-- CreateIndex
CREATE UNIQUE INDEX "case_events_case_id_seq_key" ON "case_events"("case_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "case_events_case_id_pending_order_key" ON "case_events"("case_id", "pending_order");

-- CreateIndex
CREATE INDEX "case_cards_delivery_pending_idx" ON "case_cards"("delivery_pending");

-- CreateIndex
CREATE UNIQUE INDEX "case_cards_case_id_kind_chat_id_key" ON "case_cards"("case_id", "kind", "chat_id");

-- CreateIndex
CREATE INDEX "case_card_notices_delivery_pending_idx" ON "case_card_notices"("delivery_pending");

-- CreateIndex
CREATE UNIQUE INDEX "case_card_notices_card_id_event_id_key" ON "case_card_notices"("card_id", "event_id");

-- AddForeignKey
ALTER TABLE "cases" ADD CONSTRAINT "cases_submitter_id_fkey" FOREIGN KEY ("submitter_id") REFERENCES "submitters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_card_notices" ADD CONSTRAINT "case_card_notices_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "case_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_card_notices" ADD CONSTRAINT "case_card_notices_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "case_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Anonymity and ordering constraints (hand-written; Prisma does not model
-- CHECK constraints or triggers but preserves them).

-- A case carries a submitter row and a submission time if and only if it is
-- named. An anonymous case cannot be joined to any identity.
ALTER TABLE "cases" ADD CONSTRAINT "cases_identity_matches_anonymity" CHECK (
    ("anonymous" AND "submitter_id" IS NULL AND "submitted_at" IS NULL)
    OR (NOT "anonymous" AND "submitter_id" IS NOT NULL AND "submitted_at" IS NOT NULL)
);

-- Reviewer actions carry the reviewer's Telegram id and a full timestamp.
-- Submitter actions never carry an actor id.
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_actor_matches_kind" CHECK (
    ("kind" IN ('SUBMITTER_ADDITION', 'WITHDRAWN') AND "actor_reviewer_id" IS NULL)
    OR ("kind" IN ('STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE')
        AND "actor_reviewer_id" IS NOT NULL AND "occurred_at" IS NOT NULL)
);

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

-- Submitter actions on an anonymous case are stored with a date only, a
-- named submitter's actions always carry a time (so a row without seq, which
-- has no time, always belongs to an anonymous case), and an anonymous case
-- is never flagged for a push.
CREATE FUNCTION "case_events_anonymous_date_only"() RETURNS trigger AS $$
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

CREATE TRIGGER "case_events_anonymous_date_only"
    BEFORE INSERT OR UPDATE ON "case_events"
    FOR EACH ROW EXECUTE FUNCTION "case_events_anonymous_date_only"();

-- Routing and card-copy rules (hand-written).

-- IDEA and FEEDBACK go to the team topic with a department; PERSON and
-- COMPLIANCE go to the sensitive or global reviewers, with no department.
ALTER TABLE "cases" ADD CONSTRAINT "cases_route_matches_type" CHECK (
    ("route_key" = 'team' AND "type" IN ('IDEA', 'FEEDBACK') AND "department" IS NOT NULL)
    OR ("route_key" IN ('sensitive', 'global') AND "type" IN ('PERSON', 'COMPLIANCE')
        AND "department" IS NULL AND "region" IS NULL)
);

-- A copy is pending until delivered; a delivered copy has its message id.
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_pending_matches_message" CHECK (
    ("delivery_pending" AND "message_id" IS NULL)
    OR (NOT "delivery_pending" AND "message_id" IS NOT NULL)
);

-- DM copies go to a private chat (positive id, no topic); the team copy goes
-- to a group (negative id).
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_chat_matches_kind" CHECK (
    ("kind" = 'DM_CARD' AND "chat_id" > 0 AND "thread_id" IS NULL)
    OR ("kind" = 'TEAM_CARD' AND "chat_id" < 0)
);

-- Only the copies the route calls for, and only after the case has been
-- released to reviewers (an anonymous case at its hourly batch):
--   team route:              TEAM_CARD
--   sensitive or global route: DM_CARD only; nothing reaches the team chat
CREATE FUNCTION "case_cards_match_route"() RETURNS trigger AS $$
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
        (NEW."kind" = 'TEAM_CARD' AND case_route = 'team')
        OR (NEW."kind" = 'DM_CARD' AND case_route IN ('sensitive', 'global'))
    ) THEN
        RAISE EXCEPTION 'card copy kind not allowed for this route'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "case_cards_match_route"
    BEFORE INSERT OR UPDATE ON "case_cards"
    FOR EACH ROW EXECUTE FUNCTION "case_cards_match_route"();

-- A case keeps its type and route for life, and a released case never
-- returns to pending. Together with the checks on case_cards this keeps a
-- PERSON or COMPLIANCE case from ever holding a team-chat copy, even through
-- an update of the case row itself.
CREATE FUNCTION "cases_route_is_fixed"() RETURNS trigger AS $$
BEGIN
    IF NEW."route_key" IS DISTINCT FROM OLD."route_key" OR NEW."type" IS DISTINCT FROM OLD."type" THEN
        RAISE EXCEPTION 'a case keeps its type and route'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."delivery_pending" AND NOT OLD."delivery_pending" THEN
        RAISE EXCEPTION 'a released case cannot return to pending'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "cases_route_is_fixed"
    BEFORE UPDATE ON "cases"
    FOR EACH ROW EXECUTE FUNCTION "cases_route_is_fixed"();

-- A notice belongs to a delivered copy of the same case and to an event
-- already released to reviewers (it has a seq; an anonymous submitter action
-- gets one only at the hourly batch). Notices about a reviewer action carry
-- that reviewer's first name; notices about the submitter carry none.
CREATE FUNCTION "case_card_notices_match"() RETURNS trigger AS $$
DECLARE
    card_case UUID;
    card_message INTEGER;
    event_case UUID;
    event_seq INTEGER;
    event_kind "CaseEventKind";
BEGIN
    SELECT "case_id", "message_id" INTO card_case, card_message FROM "case_cards" WHERE "id" = NEW."card_id";
    SELECT "case_id", "seq", "kind" INTO event_case, event_seq, event_kind FROM "case_events" WHERE "id" = NEW."event_id";
    IF card_case IS NULL OR event_case IS NULL THEN
        RETURN NEW; -- The foreign keys report a missing row.
    END IF;
    IF card_case <> event_case THEN
        RAISE EXCEPTION 'a notice event belongs to the copy''s case'
            USING ERRCODE = 'check_violation';
    END IF;
    IF card_message IS NULL THEN
        RAISE EXCEPTION 'a notice needs a delivered card copy'
            USING ERRCODE = 'check_violation';
    END IF;
    IF event_seq IS NULL THEN
        RAISE EXCEPTION 'a notice needs an event released to reviewers'
            USING ERRCODE = 'check_violation';
    END IF;
    IF (event_kind IN ('STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE')) <> (NEW."actor_name" IS NOT NULL) THEN
        RAISE EXCEPTION 'a notice names the actor only for reviewer actions'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "case_card_notices_match"
    BEFORE INSERT OR UPDATE ON "case_card_notices"
    FOR EACH ROW EXECUTE FUNCTION "case_card_notices_match"();
