-- TokenOwnerSince event frontier: non-destructive follow-up migration adding
-- lastEventBlock / lastEventLogIndex for deployments that already applied
-- 20261122000000_token_owner_since.
ALTER TABLE "TokenOwnerSince"
    ADD COLUMN IF NOT EXISTS "lastEventBlock" BIGINT,
    ADD COLUMN IF NOT EXISTS "lastEventLogIndex" INTEGER;

UPDATE "TokenOwnerSince"
SET
    "lastEventBlock" = COALESCE("lastEventBlock", "sinceBlock"),
    "lastEventLogIndex" = COALESCE("lastEventLogIndex", "sinceLogIndex")
WHERE "lastEventBlock" IS NULL OR "lastEventLogIndex" IS NULL;

ALTER TABLE "TokenOwnerSince"
    ALTER COLUMN "lastEventBlock" SET NOT NULL,
    ALTER COLUMN "lastEventLogIndex" SET NOT NULL;
