import { prisma } from '../prismaClient'

/**
 * Has the wallet that holds a name signed anything with it? A name can be sent
 * to any wallet (mintFor, a transfer), so the address on its profile does not
 * show that the owner joined. An Action with senderId = tokenId was signed by
 * the owner or by a session key of theirs.
 *
 * Only actions since the current owner took the name count. "Since" is the L2
 * block of the ledger's OwnerSet event, so it does not depend on when this node
 * indexed the rows.
 */

/**
 * Record an OwnerSet event atomically in PostgreSQL.
 * An older event (replay or out-of-order concurrent write) or a re-stamp of
 * the same owner is ignored via the WHERE guard on ON CONFLICT DO UPDATE.
 */
export async function recordOwnerSet(tokenId: number, owner: string, blockNumber: number, logIndex: number): Promise<void> {
  const ownerLc = owner.toLowerCase()
  const block = BigInt(blockNumber)
  await prisma.$executeRaw`
    INSERT INTO "TokenOwnerSince" ("tokenId", "owner", "previousOwner", "sinceBlock", "sinceLogIndex", "updatedAt")
    VALUES (${tokenId}, ${ownerLc}, NULL, ${block}, ${logIndex}, NOW())
    ON CONFLICT ("tokenId") DO UPDATE
    SET
      "previousOwner" = "TokenOwnerSince"."owner",
      "owner" = EXCLUDED."owner",
      "sinceBlock" = EXCLUDED."sinceBlock",
      "sinceLogIndex" = EXCLUDED."sinceLogIndex",
      "updatedAt" = NOW()
    WHERE
      (
        "TokenOwnerSince"."sinceBlock" < EXCLUDED."sinceBlock"
        OR (
          "TokenOwnerSince"."sinceBlock" = EXCLUDED."sinceBlock"
          AND "TokenOwnerSince"."sinceLogIndex" < EXCLUDED."sinceLogIndex"
        )
      )
      AND "TokenOwnerSince"."owner" <> EXCLUDED."owner"
  `
}

/**
 * True if the owner has signed something with the name since they got it. With
 * no row every action counts. So does the first OwnerSet this node saw for a
 * name that already had actions in strictly earlier blocks (it may be a
 * re-stamp, not a change of owner). An action in the same L2 block as the
 * OwnerSet does not count in either case.
 */
export async function ownerHasSigned(tokenId: number): Promise<boolean> {
  const since = await prisma.tokenOwnerSince.findUnique({
    where: { tokenId },
    select: { sinceBlock: true, previousOwner: true },
  })
  let after: bigint | null = since ? since.sinceBlock : null
  if (since && since.previousOwner === null) {
    const earlier = await prisma.action.findFirst({
      where: { senderId: tokenId, rawEvent: { blockNumber: { lt: since.sinceBlock } } },
      select: { id: true },
    })
    if (earlier) after = null
  }
  const row = await prisma.action.findFirst({
    where: {
      senderId: tokenId,
      ...(after !== null ? { rawEvent: { blockNumber: { gt: after } } } : {}),
    },
    select: { id: true },
  })
  return row !== null
}
