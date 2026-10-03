-- CreateEnum
CREATE TYPE "CaseType" AS ENUM ('IDEA', 'FEEDBACK', 'PERSON', 'COMPLIANCE');

-- CreateEnum
CREATE TYPE "CaseStatus" AS ENUM ('RECEIVED', 'SEEN', 'IN_PROGRESS', 'IMPLEMENTED', 'DECLINED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "Sentiment" AS ENUM ('POSITIVE', 'NEGATIVE');

-- CreateEnum
CREATE TYPE "CaseEventKind" AS ENUM ('STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE', 'SUBMITTER_ADDITION', 'WITHDRAWN');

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
    "route_key" VARCHAR(64) NOT NULL,
    "submitted_on" DATE NOT NULL,
    "submitted_at" TIMESTAMPTZ(3),
    "closed_on" DATE,
    "delivery_pending" BOOLEAN NOT NULL DEFAULT false,
    "event_seq" INTEGER NOT NULL DEFAULT 0,
    "card_chat_id" BIGINT,
    "card_thread_id" INTEGER,
    "card_message_id" INTEGER,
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
    "seq" INTEGER NOT NULL,
    "kind" "CaseEventKind" NOT NULL,
    "text" TEXT,
    "from_status" "CaseStatus",
    "to_status" "CaseStatus",
    "actor_reviewer_id" BIGINT,
    "occurred_on" DATE NOT NULL,
    "occurred_at" TIMESTAMPTZ(3),
    "delivery_pending" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "case_events_pkey" PRIMARY KEY ("id")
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
CREATE UNIQUE INDEX "case_events_case_id_seq_key" ON "case_events"("case_id", "seq");

-- AddForeignKey
ALTER TABLE "cases" ADD CONSTRAINT "cases_submitter_id_fkey" FOREIGN KEY ("submitter_id") REFERENCES "submitters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_events" ADD CONSTRAINT "case_events_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Anonymity constraints (hand-written; Prisma does not model CHECK
-- constraints or triggers but preserves them).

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

-- Submitter actions on an anonymous case are stored with a date only.
CREATE FUNCTION "case_events_anonymous_date_only"() RETURNS trigger AS $$
BEGIN
    IF NEW."kind" IN ('SUBMITTER_ADDITION', 'WITHDRAWN')
       AND NEW."occurred_at" IS NOT NULL
       AND EXISTS (SELECT 1 FROM "cases" WHERE "id" = NEW."case_id" AND "anonymous") THEN
        RAISE EXCEPTION 'anonymous submitter events must not store a time of day'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "case_events_anonymous_date_only"
    BEFORE INSERT OR UPDATE ON "case_events"
    FOR EACH ROW EXECUTE FUNCTION "case_events_anonymous_date_only"();
