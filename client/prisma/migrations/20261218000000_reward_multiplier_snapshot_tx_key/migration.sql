-- Add txHash to RewardMultiplierSnapshot's primary key.
--
-- RawEvent logIndex is the ActionsProcessed log index plus the action's
-- position in its batch, so two batches in one block can produce the same
-- (blockNumber, logIndex, actionIndex). With the old key, the second
-- batch's row was dropped by createMany(skipDuplicates). The multiplier and
-- balances stayed correct, but caw-activity's staking-reward and
-- distribution-by-action-type totals read only this table and came out low.
--
-- The old key is unique, so every existing row is still unique with txHash
-- added. Rows already dropped are not restored; that needs a ledger reseed.

ALTER TABLE "RewardMultiplierSnapshot" DROP CONSTRAINT "RewardMultiplierSnapshot_pkey";

ALTER TABLE "RewardMultiplierSnapshot"
  ADD CONSTRAINT "RewardMultiplierSnapshot_pkey"
  PRIMARY KEY ("blockNumber", "txHash", "logIndex", "actionIndex");
