import { prisma } from '../prismaClient'
import { PrismaClient } from '@prisma/client'
import { extractHashtagBodies, extractHashtagBodiesWithDisplay } from './hashtagRegex'

type TxClient = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]

/**
 * Extract hashtags from text content. Returns lowercased bodies (no `#`/`$`),
 * deduped, with pure-numeric tags filtered out. Recognition rules live in
 * tools/hashtagRegex.ts so the server, search index, composer highlighter,
 * and feed renderer all agree.
 */
export function extractHashtags(content: string): string[] {
  return extractHashtagBodies(content)
}


/**
 * Process hashtags for a caw
 * Creates hashtag entries if they don't exist, creates caw-hashtag associations,
 * and updates usage counts
 */
export async function processHashtagsForCaw(cawId: number, content: string, txClient?: TxClient): Promise<void> {
  const db = txClient || prisma
  console.log(`[processHashtagsForCaw] Called with cawId=${cawId}, content="${content}"`)
  const hashtags = extractHashtagBodiesWithDisplay(content)
  console.log(`[processHashtagsForCaw] Extracted hashtags:`, hashtags)

  if (hashtags.length === 0) {
    console.log(`[processHashtagsForCaw] No hashtags found, returning early`)
    return
  }

  // Process each hashtag
  for (const { name: hashtagName, displayName } of hashtags) {
    try {
      // First, check if this caw-hashtag association already exists
      // to avoid double-counting when called multiple times for the same caw
      const existingHashtag = await db.hashtag.findUnique({
        where: { name: hashtagName }
      })

      if (existingHashtag) {
        // Check if association already exists
        const existingAssociation = await db.cawHashtag.findUnique({
          where: {
            cawId_hashtagId: {
              cawId: cawId,
              hashtagId: existingHashtag.id
            }
          }
        })

        if (existingAssociation) {
          // Association already exists, skip to avoid double-counting
          continue
        }

        // Association doesn't exist, increment count and create it
        await db.hashtag.update({
          where: { id: existingHashtag.id },
          data: {
            usageCount: { increment: 1 },
            updatedAt: new Date()
          }
        })

        await db.cawHashtag.create({
          data: {
            cawId: cawId,
            hashtagId: existingHashtag.id
          }
        })
      } else {
        // Hashtag doesn't exist, create it with count 1.
        // displayName captures the casing as the *first* author typed it —
        // subsequent uses with different casing don't overwrite it. That's
        // why we only set it here in the create path, not in the update
        // path above.
        const newHashtag = await db.hashtag.create({
          data: {
            name: hashtagName,
            displayName,
            usageCount: 1
          }
        })

        // Create caw-hashtag association
        await db.cawHashtag.create({
          data: {
            cawId: cawId,
            hashtagId: newHashtag.id
          }
        })
      }
    } catch (error) {
      console.error(`Error processing hashtag "${hashtagName}" for caw ${cawId}:`, error)
      // Continue processing other hashtags even if one fails
    }
  }
}

/**
 * Drop the hashtag associations of caws that are about to be deleted, and
 * lower each tag's usageCount by the associations dropped (never below 0).
 *
 * Call it in the same transaction as the delete, before it. CawHashtag rows
 * go away with their caw through onDelete: Cascade, but nothing lowers the
 * count then, so a deleted caw kept counting toward its tags. The rows are
 * deleted here, in one statement with the count update, so the cascade finds
 * nothing left and a second call for the same caws changes nothing.
 */
export async function releaseHashtagsForCaws(
  db: Pick<TxClient, '$executeRaw'>,
  cawIds: number[],
): Promise<void> {
  if (cawIds.length === 0) return
  await db.$executeRaw`
    WITH gone AS (
      DELETE FROM "CawHashtag" WHERE "cawId" = ANY(${cawIds}::int[]) RETURNING "hashtagId"
    ), dropped AS (
      SELECT "hashtagId", COUNT(*)::int AS n FROM gone GROUP BY "hashtagId"
    )
    UPDATE "Hashtag" h
    SET "usageCount" = GREATEST(h."usageCount" - dropped.n, 0), "updatedAt" = NOW()
    FROM dropped
    WHERE h.id = dropped."hashtagId"
  `
}

/**
 * Lock the caws about to be deleted and return the ids that still have
 * `status` (any status when omitted). Call it in the delete's transaction,
 * after selecting the candidates and before releaseHashtagsForCaws().
 *
 * Without the lock, a caw selected as FAILED (or PENDING) can be confirmed
 * by the indexer (handleCawAction sets it to SUCCESS) between the select
 * and the delete. The status-checked delete then skips it, but its hashtags
 * would already be released, leaving a live caw without them. FOR UPDATE
 * waits for such a write and re-checks the status against its result, and a
 * write that comes later waits until the delete has committed.
 */
export async function lockCawsForDelete(
  db: Pick<TxClient, '$queryRaw'>,
  cawIds: number[],
  status?: 'FAILED' | 'PENDING',
): Promise<number[]> {
  if (cawIds.length === 0) return []
  const rows = status
    ? await db.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM "Caw" WHERE id = ANY(${cawIds}::int[]) AND status::text = ${status} FOR UPDATE`
    : await db.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM "Caw" WHERE id = ANY(${cawIds}::int[]) FOR UPDATE`
  return rows.map(r => r.id)
}

/**
 * Remove hashtag associations for a caw and update usage counts
 * Used when a caw is deleted or modified
 */
export async function removeHashtagsForCaw(cawId: number): Promise<void> {
  try {
    await releaseHashtagsForCaws(prisma, [cawId])
  } catch (error) {
    console.error(`Error removing hashtags for caw ${cawId}:`, error)
  }
}

/**
 * Update hashtags for a caw when content is modified
 * Removes old associations and creates new ones
 */
export async function updateHashtagsForCaw(cawId: number, newContent: string): Promise<void> {
  try {
    // Remove existing hashtag associations
    await removeHashtagsForCaw(cawId)

    // Process new hashtags
    await processHashtagsForCaw(cawId, newContent)
  } catch (error) {
    console.error(`Error updating hashtags for caw ${cawId}:`, error)
  }
}

/**
 * Get trending hashtags within a time window
 * @param since - Date to start counting from (null for all time)
 * @param limit - Max number of results
 */
async function getHashtagsInWindow(since: Date | null, limit: number): Promise<Array<{name: string, usageCount: number}>> {
  if (since) {
    const hashtags = await prisma.$queryRaw<Array<{name: string, displayName: string | null, usageCount: bigint}>>`
      SELECT h.name, h."displayName", COUNT(ch.id) as "usageCount"
      FROM "Hashtag" h
      INNER JOIN "CawHashtag" ch ON ch."hashtagId" = h.id
      INNER JOIN "Caw" c ON c.id = ch."cawId"
      WHERE c.status = 'SUCCESS'
        AND c."createdAt" >= ${since}
      GROUP BY h.id, h.name, h."displayName"
      ORDER BY COUNT(ch.id) DESC
      LIMIT ${limit}
    `
    // Prefer original-casing displayName when present; fall back to the
    // canonical lowercase name for older rows without displayName.
    return hashtags.map(h => ({ name: h.displayName || h.name, usageCount: Number(h.usageCount) }))
  } else {
    // All time - use the simpler indexed query
    const hashtags = await prisma.hashtag.findMany({
      orderBy: { usageCount: 'desc' },
      take: limit,
      select: { name: true, displayName: true, usageCount: true }
    })
    return hashtags.map(h => ({ name: h.displayName || h.name, usageCount: h.usageCount }))
  }
}

/**
 * Get trending hashtags
 * Returns hashtags based on recent usage (last 24 hours), with fallback to longer periods
 * if there aren't enough recent hashtags
 */
export async function getTrendingHashtags(limit: number = 20): Promise<Array<{name: string, usageCount: number}>> {
  try {
    // Time windows to try: 24 hours, 7 days, 30 days, all time
    const timeWindows = [
      { hours: 24, minResults: Math.ceil(limit / 2) },  // Need at least half for 24h
      { hours: 24 * 7, minResults: Math.ceil(limit / 2) },  // Need at least half for 7d
      { hours: 24 * 30, minResults: 1 },  // Need at least 1 for 30d
      { hours: null, minResults: 0 }  // All time fallback
    ]

    for (const window of timeWindows) {
      const since = window.hours
        ? new Date(Date.now() - window.hours * 60 * 60 * 1000)
        : null

      const results = await getHashtagsInWindow(since, limit)

      if (results.length >= window.minResults || window.hours === null) {
        return results
      }
    }

    return []
  } catch (error) {
    console.error('Error fetching trending hashtags:', error)
    // Fallback to simple query if raw query fails
    try {
      const hashtags = await prisma.hashtag.findMany({
        orderBy: { usageCount: 'desc' },
        take: limit,
        select: { name: true, displayName: true, usageCount: true }
      })
      return hashtags.map(h => ({ name: h.displayName || h.name, usageCount: h.usageCount }))
    } catch {
      return []
    }
  }
}

/**
 * Search hashtags by name
 * Returns hashtags that match the search term
 */
export async function searchHashtags(searchTerm: string, limit: number = 10): Promise<Array<{name: string, usageCount: number}>> {
  try {
    const hashtags = await prisma.hashtag.findMany({
      where: {
        name: {
          contains: searchTerm.toLowerCase(),
          mode: 'insensitive'
        }
      },
      orderBy: { usageCount: 'desc' },
      take: limit,
      select: {
        name: true,
        displayName: true,
        usageCount: true
      }
    })

    return hashtags.map(h => ({ name: h.displayName || h.name, usageCount: h.usageCount }))
  } catch (error) {
    console.error('Error searching hashtags:', error)
    return []
  }
}