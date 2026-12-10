// cli/src/steps/ensureManualSql.js
//
// `prisma db push` materializes plain columns/indexes from schema.prisma
// but does NOT create partial expression indexes (a UNIQUE index with a
// WHERE clause, or one over an expression like COALESCE(...)) -- those
// only exist as hand-rolled migration.sql files, and db push never runs
// migrations. installRunInstall already created these once (see the
// "Ensuring notification-group index" step), but that only runs on
// `caw install`. Anyone who runs `npm run prisma:reset` / `prisma db
// push --force-reset` directly bypasses that step, and every partial
// index created there is silently lost.
//
// Discovered 2026-08-20: a live V2 node had been through prisma:reset
// (via CawProfileLedger wiring-bug recovery) without ever going through
// install.js's index step, and had zero rows in _prisma_migrations --
// meaning it had never been under normal `prisma migrate deploy`
// management at all. Two partial indexes were missing as a result:
//   - NotificationGroup's open-bucket uniqueness (crash-loops
//     createNotificationWithGroup's ON CONFLICT with 42P10 on every
//     notification -- 5000+ failures/4 days on that node)
//   - TxQueue's active-cawonce uniqueness (silently disables the
//     duplicate-in-flight-transaction guard)
//
// This module is the single place both gaps (and any future ones of
// the same shape) are defined, so it can be:
//   1. Called automatically right after `prisma db push` in both
//      install.js and a wrapped prisma:reset path, so this can't
//      silently regress again.
//   2. Run standalone as a recovery/doctor command for nodes that are
//      already in this state (like the one that surfaced this).
//
// Each entry checks for pre-existing duplicate rows before creating its
// index -- a partial unique index over data that already violates it
// will fail to create, so we check first and report rather than
// attempting a CREATE that would just error out uglier.

import { execFileSync } from 'child_process'

export const MANUAL_SQL_INDEXES = [
  {
    name: 'NotificationGroup_open_bucket_key',
    table: 'NotificationGroup',
    // Mirrors NotificationService.ts's ON CONFLICT target exactly.
    duplicateCheckSql: `
      SELECT "userId", type, COALESCE("targetKey", '') AS bucket, COUNT(*)
      FROM "NotificationGroup"
      WHERE "isRead" = false
      GROUP BY "userId", type, COALESCE("targetKey", '')
      HAVING COUNT(*) > 1;
    `,
    createSql: `
      CREATE UNIQUE INDEX IF NOT EXISTS "NotificationGroup_open_bucket_key"
        ON "NotificationGroup" ("userId", "type", (COALESCE("targetKey", '')))
        WHERE "isRead" = false;
    `,
  },
  {
    name: 'TxQueue_senderId_cawonce_active_unique',
    table: 'TxQueue',
    // Mirrors the active-status list from
    // 20260429100000_add_txqueue_cawonce_unique/migration.sql exactly.
    duplicateCheckSql: `
      SELECT "senderId", "cawonce", COUNT(*)
      FROM "TxQueue"
      WHERE status IN ('pending', 'processing', 'awaiting_indexer', 'waiting_for_deposit')
        AND "cawonce" IS NOT NULL
      GROUP BY "senderId", "cawonce"
      HAVING COUNT(*) > 1;
    `,
    createSql: `
      CREATE UNIQUE INDEX IF NOT EXISTS "TxQueue_senderId_cawonce_active_unique"
        ON "TxQueue" ("senderId", "cawonce")
        WHERE status IN ('pending', 'processing', 'awaiting_indexer', 'waiting_for_deposit')
          AND "cawonce" IS NOT NULL;
    `,
  },
]

// Query params that Prisma understands but libpq/psql rejects with
// 'invalid URI query parameter'. Anything NOT in this set is passed through
// to psql -- crucially the libpq-valid ones (sslmode, sslrootcert, sslcert,
// sslkey, connect_timeout, application_name, ...) MUST be preserved, since
// stripping the whole query string breaks psql on any SSL-required database
// (i.e. production).
const PRISMA_ONLY_PARAMS = new Set([
  'connection_limit',
  'pool_timeout',
  'socket_timeout',
  'pgbouncer',
  'schema',
  'statement_cache_size',
  'sslidentity',
  'sslpassword',
])

function stripPrismaOnlyParams(dbUrl) {
  if (!dbUrl || !dbUrl.includes('?')) return dbUrl
  const [base, query] = dbUrl.split('?')
  const kept = query
    .split('&')
    .filter(Boolean)
    .filter((kv) => !PRISMA_ONLY_PARAMS.has(kv.split('=')[0].toLowerCase()))
  return kept.length ? `${base}?${kept.join('&')}` : base
}

function runPsql(dbUrl, sql) {
  // Strip Prisma-specific query params (e.g. ?connection_limit=40&pool_timeout=30)
  // that cause psql to fail with 'invalid URI query parameter', while KEEPING
  // libpq-valid ones like sslmode so psql can still connect to a TLS-required DB.
  const cleanUrl = stripPrismaOnlyParams(dbUrl)
  // execFileSync with an argv array: no shell is involved, so a DATABASE_URL
  // whose password contains `$`, `"`, backticks or `;` is passed to psql
  // verbatim instead of being interpreted (or executed) by /bin/sh. The SQL
  // itself is a fixed string from MANUAL_SQL_INDEXES, never caller input.
  return execFileSync(
    'psql',
    [cleanUrl, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

function inspectManualSqlIndex(dbUrl, { name, table }) {
  const status = runPsql(
    dbUrl,
    `SELECT CASE bool_and(i.indisvalid)
       WHEN true THEN 'already-present'
       WHEN false THEN 'invalid'
       ELSE 'missing'
     END
     FROM pg_index i
     JOIN pg_class tbl ON tbl.oid = i.indrelid
     JOIN pg_class idx ON idx.oid = i.indexrelid
     WHERE tbl.relname = '${table}' AND idx.relname = '${name}';`,
  ).trim()
  if (status === 'invalid') return { name, status, error: 'index is invalid and requires manual repair' }
  return { name, status }
}

/**
 * Ensures every index in MANUAL_SQL_INDEXES exists, creating it if
 * missing. Returns a per-index result so callers (install.js's spinner,
 * or a standalone doctor command) can report specifics rather than a
 * single pass/fail.
 *
 * Never touches data -- if an index is missing AND duplicates exist
 * that would violate it, that entry is reported as 'blocked' with the
 * duplicate rows rather than silently skipped or force-created.
 */
/**
 * Read-only variant of ensureManualSqlIndexes -- reports missing and invalid
 * indexes without creating anything. Used by `caw doctor` without
 * --fix, which promises never to write.
 */
export function checkManualSqlIndexes(dbUrl) {
  return MANUAL_SQL_INDEXES.map(entry => inspectManualSqlIndex(dbUrl, entry))
}

export function ensureManualSqlIndexes(dbUrl) {
  const results = []
  for (const entry of MANUAL_SQL_INDEXES) {
    try {
      const existing = inspectManualSqlIndex(dbUrl, entry)
      if (existing.status !== 'missing') {
        results.push(existing)
        continue
      }
      const duplicates = runPsql(dbUrl, entry.duplicateCheckSql).trim()
      if (duplicates.length > 0) {
        results.push({ name: entry.name, status: 'blocked', duplicates })
        continue
      }
      runPsql(dbUrl, entry.createSql)
      // IF NOT EXISTS can skip a same-named index created since the first check.
      const after = inspectManualSqlIndex(dbUrl, entry)
      if (after.status === 'already-present') results.push({ name: entry.name, status: 'created' })
      else if (after.status === 'invalid') results.push(after)
      else results.push({ name: entry.name, status: 'error', error: 'index is missing after creation' })
    } catch (e) {
      results.push({ name: entry.name, status: 'error', error: e.message })
    }
  }
  return results
}
