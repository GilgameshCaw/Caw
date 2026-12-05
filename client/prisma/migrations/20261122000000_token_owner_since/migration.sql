-- TokenOwnerSince: current-state table recording the L2 OwnerSet ownership
-- acquisition boundary (sinceBlock/sinceLogIndex) and the highest accepted
-- event frontier (lastEventBlock/lastEventLogIndex). See utils/ownerSigned.ts.
CREATE TABLE IF NOT EXISTS "TokenOwnerSince" (
    "tokenId" INTEGER NOT NULL,
    "owner" TEXT NOT NULL,
    "previousOwner" TEXT,
    "sinceBlock" BIGINT NOT NULL,
    "sinceLogIndex" INTEGER NOT NULL,
    "lastEventBlock" BIGINT NOT NULL,
    "lastEventLogIndex" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TokenOwnerSince_pkey" PRIMARY KEY ("tokenId")
);
