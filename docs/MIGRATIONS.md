# Migrations — operator guide

Short reference for running an existing CAW node through schema changes. Authors of new migrations should also read `feedback_migration_if_not_exists.md` (the always-add-IF-NOT-EXISTS rule) and the smell check in `cli/src/steps/update.js`.

## Normal flow

`caw update` does the right thing:

1. `git pull --ff-only`
2. `prisma migrate deploy` — applies any pending migrations
3. **Schema verification** — confirms the live DB has every table and scalar column declared in `schema.prisma`. Aborts the update if anything is missing.
4. Frontend rebuild (only if FE files changed)
5. `pm2 restart` (only after every check above passes)

The verifier in step 3 is the safety net for the failure mode below. If it fails, the service is **not** restarted — your existing pm2 process keeps serving traffic against the schema it was built for.

## Recovery: `prisma migrate resolve` left the DB drifted

Symptom: `caw update` aborts at step 3 with output like:

```
✗ Database schema does NOT match schema.prisma

  Missing columns:
    - TxQueue.clientVersion
    - TxQueue.clientOrigin
    - User.xBadgeVisible
  Missing tables:
    - WalletXLink

  This usually means a migration was marked applied via
  `prisma migrate resolve` without actually running its SQL.
```

This happens when an operator (or an AI helper) tells Prisma a migration is done without actually running the SQL — `_prisma_migrations` reads clean and `prisma migrate deploy` skips it on subsequent runs, but the columns/tables it would have created aren't there.

### Fix it by hand

Historical migrations vary in whether they can be reapplied. For example,
`20260428200000_add_pending_quicksign_hash` adds a column without an existence
check. PostgreSQL returns `42701` (duplicate column) if that column already
exists.

Back up the database before repairing drift. Compare the affected objects
against both the live schema and the migration SQL, and test the repair on a
database copy. If only part of a migration is missing, apply only the statements
needed to repair that drift. The example below applies to a database where all
statements in the selected migration have been checked and can be run safely.

```bash
cd /var/www/<your-domain>

# 1. Find the migration that adds a missing column or table:
grep -rl "xBadgeVisible" client/prisma/migrations/
# → client/prisma/migrations/20260503000000_wallet_x_link/migration.sql

# 2. Apply the reviewed migration. DATABASE_URL is in client/.env.
psql -v ON_ERROR_STOP=1 "$(grep ^DATABASE_URL= client/.env | cut -d= -f2-)" \
  -f client/prisma/migrations/20260503000000_wallet_x_link/migration.sql

# 3. Repeat for any other migration the verifier flagged.

# 4. Re-run the update, then confirm the API comes back online.
sudo caw update
```

Review each affected migration individually. Avoid replaying the migration directory over an existing database.

### Retry when the code is already current

An update can pull the new Git revision and then stop at schema verification.
After you apply the missing SQL, a plain `caw update` can report
`Already at latest` and exit before schema verification or the PM2 restart.
If it does, set `API_BASE_URL` to the node's API address and rerun the
post-pull steps.

```bash
sudo caw update --rebuild
sudo caw status
curl -fsS -w '\nHTTP %{http_code}\n' "$API_BASE_URL/api/health"
```

`--rebuild` reruns dependency installation, Prisma generation, and the
frontend build as part of the update. Check that the schema verifier passes,
PM2 shows the API online, and the health check returns HTTP 200. Set
`API_BASE_URL` to the node's API address, and confirm that an existing post
or profile is still readable.


### Escape hatch (use sparingly)

`caw update --skip-verify-schema` proceeds past the verifier. Reach for this only when you know exactly what's mismatched and that it's intentional (e.g. a column you removed by hand and the schema hasn't been updated yet). Fix the underlying drift and remove the flag on the next run.

## Recovery: migration history is missing

Use this procedure when the existing database contains application data but its
`public._prisma_migrations` table is missing or empty. A first `caw update` can
treat historical migrations as pending and stop at the destructive-migration
guard. Keep the old database available for rollback and build a separate
database from the checked-in migrations.

1. **Prepare a consistent backup.** Record the installed Git revision and keep a
   secure copy of `client/.env`. As the operator, suspend API writes and
   stop or drain background workers and indexers before taking the final backup.
   Confirm writes have stopped and maintain that suspension through restoration,
   verification and cutover. The backup and update commands do not establish
   this write barrier. Account for the PM2 restart during update so writers
   stay suspended until cutover checks are complete. Take a
   full backup of the old database with `pg_dump` and verify that
   `pg_restore --list` can read it. Also create a data-only archive for the
   restore. Set `BACKUP_DIR` to an absolute path in a directory accessible only
   to the operator. Use a libpq-compatible connection URL for PostgreSQL tools
   (omit Prisma-only options such as `schema=public`).

   ```bash
   pg_dump --format=custom --file="$BACKUP_DIR/old-db.dump" "$OLD_PG_URL"
   pg_restore --list "$BACKUP_DIR/old-db.dump"
   pg_dump --format=custom --data-only --file="$BACKUP_DIR/old-data.dump" "$OLD_PG_URL"
   ```

2. **Apply the checked-in migrations to an empty database.** Create a separate
   database with credentials that allow migrations. Run this from the
   installation's `client` directory at the recorded Git revision, using a
   Prisma connection URL that points to the new database. Set `CAW_INSTALL_DIR`
   to the installation root. This creates a
   migration history from the SQL that was actually applied.

   ```bash
   cd "$CAW_INSTALL_DIR/client"
   DATABASE_URL="$NEW_PRISMA_URL" npx prisma migrate deploy
   DATABASE_URL="$NEW_PRISMA_URL" npx prisma migrate status
   ```

3. **Restore data and check it before switching over.** Use
   `pg_restore --list old-data.dump` to prepare a restore list. Leave out any
   old `_prisma_migrations` entries and order table data so referenced rows
   load before dependent rows. Keep foreign keys enabled. Review sequence
   entries as well. If a sequence was renamed, transfer its state to the
   sequence owned by the corresponding target column. If table or column
   definitions differ, resolve the data mapping on the new database before
   proceeding.

   ```bash
   pg_restore --list "$BACKUP_DIR/old-data.dump" > "$BACKUP_DIR/restore.list"
   # Review and edit restore.list as described above.
   pg_restore --exit-on-error --single-transaction --use-list="$BACKUP_DIR/restore.list" \
     --dbname="$NEW_PG_URL" "$BACKUP_DIR/old-data.dump"
   ```

   Compare row counts and values against the old database, including post IDs,
   content and reply links, profile IDs and handles, and per-profile balances
   and ledger state. Stop if data is missing or differs unexpectedly.

4. **Switch the node to the new database and verify the update.** Set
   `DATABASE_URL` in `client/.env` to the new Prisma URL. Run the normal
   update and confirm that schema verification and the PM2 restart succeed.
   If an earlier attempt pulled the latest code before stopping and the CLI
   reports `Already at latest`, use `sudo caw update --rebuild` to rerun the
   post-pull steps. Set `API_BASE_URL` to the API address for this node.

   ```bash
   sudo caw update
   sudo caw status
   curl -fsS -w '\nHTTP %{http_code}\n' "$API_BASE_URL/api/health"
   ```

   Confirm PM2 shows the API online, the health check returns HTTP 200, and a
   restored post or profile is readable through the API. Keep the old database
   and backup through verification. If verification fails before writes resume,
   restore the former connection settings and restart against the old database.
   After writes resume, reconcile any new data before switching back.

## What the verifier does and doesn't check

It checks:

- Every model declared in `schema.prisma` has a matching `public.<ModelName>` table.
- Every scalar field (primitive type or enum) has a matching column on that table.

It does **not** check:

- Column types (a `String` column declared as `Int` in the DB will pass).
- Nullability (`@?` is not enforced).
- Indexes, unique constraints, or foreign keys.
- Relation fields (those don't have DB columns).

This is intentional: the failure mode it exists to catch is "column entirely missing." Type drift is rare in practice and would need a Prisma↔Postgres type-mapping table that's bigger than the bug.

## Author note: `@@map`

The verifier asserts that no model uses `@@map(...)`. None do today. If you need to add one — e.g. to rename a Prisma model without renaming the underlying table — also update `parsePrismaSchemaTables` in `cli/src/steps/update.js` to honor the override. The assertion will fail loudly to remind you.
