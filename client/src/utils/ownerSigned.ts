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
 *
 * Ordering frontier (`lastEventBlock`, `lastEventLogIndex`) is tracked
 * separately from the ownership acquisition boundary (`sinceBlock`,
 * `sinceLogIndex`):
 * - Older events (`(lastEventBlock, lastEventLogIndex) >= new`) are ignored.
 * - A newer event with a DIFFERENT owner advances both the frontier and the
 *   acquisition boundary, setting `previousOwner` to the prior DB `owner`.
 * - A newer event with the SAME owner (re-stamp) advances only the frontier
 *   (`lastEventBlock`, `lastEventLogIndex`, `updatedAt`) while preserving
 *   `previousOwner`, `sinceBlock`, and `sinceLogIndex` so out-of-order older
 *   events from another owner cannot overwrite the current owner.
 *
 * When `options.expectedGen` is provided, the write is fenced in PostgreSQL
 * against `ChainData[genKey].value.gen = expectedGen` so a stale sync
 * generation's already-admitted query cannot commit after a service restart.
 */
export async function recordOwnerSet(
  tokenId: number,
  owner: string,
  blockNumber: number,
  logIndex: number,
  options?: { expectedGen?: number; genKey?: string },
): Promise<void> {
  const ownerLc = owner.toLowerCase()
  const block = BigInt(blockNumber)
  if (options?.expectedGen !== undefined) {
    const genKey = options.genKey ?? 'l2_owner_set_generation'
    const expectedGen = BigInt(options.expectedGen)
    await prisma.$executeRaw`
      INSERT INTO "TokenOwnerSince" (
        "tokenId", "owner", "previousOwner",
        "sinceBlock", "sinceLogIndex",
        "lastEventBlock", "lastEventLogIndex",
        "updatedAt"
      )
      SELECT
        ${tokenId}, ${ownerLc}, NULL,
        ${block}, ${logIndex},
        ${block}, ${logIndex},
        NOW()
      WHERE EXISTS (
        SELECT 1 FROM "ChainData"
        WHERE "key" = ${genKey}
          AND ("value"->>'gen')::bigint = ${expectedGen}
        FOR SHARE
      )
      ON CONFLICT ("tokenId") DO UPDATE
      SET
        "previousOwner" = CASE
          WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN "TokenOwnerSince"."owner"
          ELSE "TokenOwnerSince"."previousOwner"
        END,
        "owner" = CASE
          WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."owner"
          ELSE "TokenOwnerSince"."owner"
        END,
        "sinceBlock" = CASE
          WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."sinceBlock"
          ELSE "TokenOwnerSince"."sinceBlock"
        END,
        "sinceLogIndex" = CASE
          WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."sinceLogIndex"
          ELSE "TokenOwnerSince"."sinceLogIndex"
        END,
        "lastEventBlock" = EXCLUDED."lastEventBlock",
        "lastEventLogIndex" = EXCLUDED."lastEventLogIndex",
        "updatedAt" = NOW()
      WHERE
        (
          "TokenOwnerSince"."lastEventBlock" < EXCLUDED."lastEventBlock"
          OR (
            "TokenOwnerSince"."lastEventBlock" = EXCLUDED."lastEventBlock"
            AND "TokenOwnerSince"."lastEventLogIndex" < EXCLUDED."lastEventLogIndex"
          )
        )
        AND EXISTS (
          SELECT 1 FROM "ChainData"
          WHERE "key" = ${genKey}
            AND ("value"->>'gen')::bigint = ${expectedGen}
          FOR SHARE
        )
    `
    return
  }

  await prisma.$executeRaw`
    INSERT INTO "TokenOwnerSince" (
      "tokenId", "owner", "previousOwner",
      "sinceBlock", "sinceLogIndex",
      "lastEventBlock", "lastEventLogIndex",
      "updatedAt"
    )
    VALUES (
      ${tokenId}, ${ownerLc}, NULL,
      ${block}, ${logIndex},
      ${block}, ${logIndex},
      NOW()
    )
    ON CONFLICT ("tokenId") DO UPDATE
    SET
      "previousOwner" = CASE
        WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN "TokenOwnerSince"."owner"
        ELSE "TokenOwnerSince"."previousOwner"
      END,
      "owner" = CASE
        WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."owner"
        ELSE "TokenOwnerSince"."owner"
      END,
      "sinceBlock" = CASE
        WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."sinceBlock"
        ELSE "TokenOwnerSince"."sinceBlock"
      END,
      "sinceLogIndex" = CASE
        WHEN "TokenOwnerSince"."owner" <> EXCLUDED."owner" THEN EXCLUDED."sinceLogIndex"
        ELSE "TokenOwnerSince"."sinceLogIndex"
      END,
      "lastEventBlock" = EXCLUDED."lastEventBlock",
      "lastEventLogIndex" = EXCLUDED."lastEventLogIndex",
      "updatedAt" = NOW()
    WHERE
      "TokenOwnerSince"."lastEventBlock" < EXCLUDED."lastEventBlock"
      OR (
        "TokenOwnerSince"."lastEventBlock" = EXCLUDED."lastEventBlock"
        AND "TokenOwnerSince"."lastEventLogIndex" < EXCLUDED."lastEventLogIndex"
      )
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
