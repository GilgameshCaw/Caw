// src/utils/blockCheckpoint.ts
//
// "Last block read" checkpoint for the L1 block-poll watchers
// (DepositWatcher, NftTransferWatcher).
//
// These watchers used to keep the checkpoint in Redis only. When the key was
// missing at startup (Redis restarted without persistence, the key was
// evicted, or the install's config moved the watcher to another Redis DB
// number), they fell through to the configured startBlock or, with none set,
// to the current head. Nothing told that apart from a first start, so every
// deposit / transfer between the lost checkpoint and the head was skipped
// without a log line saying so.
//
// The checkpoint is now also kept in the ChainData table, the same place
// ValidatorService keeps its own block checkpoint. Postgres is the install's
// durable store and is per install, so it survives a Redis wipe and is not
// shared between installs on one host the way a db-0 Redis key is. Reads
// prefer the DB copy and fall back to Redis, so a node upgrading from a
// Redis-only checkpoint resumes from it once and writes the DB copy on its
// next poll.

export interface CheckpointRedis {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<unknown>
}

export interface CheckpointDb {
  chainData: {
    findUnique(args: { where: { key: string } }): Promise<{ value: unknown } | null>
    upsert(args: {
      where: { key: string }
      update: { value: number }
      create: { key: string; value: number }
    }): Promise<unknown>
  }
}

export type BlockCheckpoint = { block: number; source: 'db' | 'redis' }

function parseBlock(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

export async function readBlockCheckpoint(
  redis: CheckpointRedis,
  db: CheckpointDb,
  key: string,
): Promise<BlockCheckpoint | null> {
  const row = await db.chainData.findUnique({ where: { key } })
  const fromDb = row ? parseBlock(row.value) : null
  if (fromDb !== null) return { block: fromDb, source: 'db' }
  const fromRedis = parseBlock(await redis.get(key))
  if (fromRedis !== null) return { block: fromRedis, source: 'redis' }
  return null
}

export async function saveBlockCheckpoint(
  redis: CheckpointRedis,
  db: CheckpointDb,
  key: string,
  block: number,
): Promise<void> {
  await db.chainData.upsert({ where: { key }, update: { value: block }, create: { key, value: block } })
  await redis.set(key, String(block))
}
