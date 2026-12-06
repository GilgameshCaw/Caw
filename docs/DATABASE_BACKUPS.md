# Scheduled PostgreSQL backups and restore checks

This guide covers a native Ubuntu or Debian CAW node with local PostgreSQL and systemd. Schedule a backup of the running database, then rehearse recovery in a separate database. For schema changes and database cutover, see the [migration guide](./MIGRATIONS.md).

A PostgreSQL dump contains the database schema and rows, including Prisma migration history when present. Keep a separate recovery copy of the node configuration and any media stored outside PostgreSQL. Database dumps contain application data, so restrict access and arrange an encrypted off-host copy and retention schedule.

## Set up a scheduled backup

Find the database name in the node's configuration without printing its connection URL or credentials. The following example uses `caw_default`. Run the commands on the PostgreSQL host.

Create the backup directory:

```bash
sudo install -d -o root -g root -m 0700 /var/backups/caw
```

Save this script as `/usr/local/sbin/caw-postgres-backup`, owned by root and executable (mode `0755`):

```bash
#!/bin/bash
set -euo pipefail
umask 077

database="${1:?Specify the CAW database name}"
backup_dir=/var/backups/caw
stage=$(mktemp "$backup_dir/.caw-dump.XXXXXXXX")
trap 'rm -f -- "$stage"' EXIT

/usr/sbin/runuser -u postgres -- /usr/bin/pg_dump --format=custom --dbname="$database" > "$stage"
/usr/bin/pg_restore --list "$stage" >/dev/null
stamp=$(date -u +%Y%m%dT%H%M%S%NZ)
archive="$backup_dir/$database-$stamp.dump"
mv -- "$stage" "$archive"
printf 'Saved %s\n' "$archive"
```

The script writes to a temporary file on the same filesystem. It publishes a new archive only after `pg_dump` succeeds and `pg_restore --list` can read its table of contents. For each backup, the database can continue serving reads and writes. [PostgreSQL pg_dump documentation](https://www.postgresql.org/docs/16/app-pgdump.html)

Save this as `/etc/systemd/system/caw-postgres-backup.service`. In `ExecStart`, use your CAW database name.

```ini
[Unit]
Description=Back up the CAW PostgreSQL database
After=postgresql.service
Requires=postgresql.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/caw-postgres-backup caw_default
```

Save this as `/etc/systemd/system/caw-postgres-backup.timer`. This example runs daily at 03:00 in the host's local time zone. `Persistent=true` catches up after downtime. [systemd.timer documentation](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)

```ini
[Unit]
Description=Schedule the CAW PostgreSQL backup

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

Run the backup service once and inspect the journal before enabling the timer:

```bash
sudo systemctl daemon-reload
sudo systemctl start caw-postgres-backup.service
sudo journalctl -u caw-postgres-backup.service -n 20 --no-pager
sudo systemctl enable --now caw-postgres-backup.timer
systemctl list-timers caw-postgres-backup.timer
```

Check the journal and the age of the newest successful archive regularly. A restore drill verifies whether the archive is usable.

### Clean up an interrupted backup

A backup process killed with `SIGKILL` can leave a hidden file named `.caw-dump.` followed by eight characters. Select completed archives for restore by their `.dump` suffix.

1. Pause the timer. If you start backups manually or use another scheduler for this directory, pause those jobs and confirm that their backup and `pg_dump` processes have finished.

   ```bash
   sudo systemctl stop caw-postgres-backup.timer
   systemctl show caw-postgres-backup.timer -p ActiveState
   systemctl show caw-postgres-backup.service -p ActiveState -p MainPID
   systemctl list-jobs --no-pager
   ```

2. Wait until the timer shows `ActiveState=inactive`, the backup service shows `ActiveState=inactive` or `failed` and `MainPID=0`, and the job list has no queued backup service start. Once all backup processes are finished, list the hidden files, review the list, and delete only those files.

   ```bash
   sudo find /var/backups/caw -maxdepth 1 -type f -name '.caw-dump.????????' ! -name '*.dump' -print
   sudo find /var/backups/caw -maxdepth 1 -type f -name '.caw-dump.????????' ! -name '*.dump' -delete
   ```

3. Start the timer again if it was running before the cleanup.

   ```bash
   sudo systemctl start caw-postgres-backup.timer
   ```

### Set retention and remove expired backups

Monitor the filesystem that holds the backups and the space used by the backup directory. Check both on the database host and check the backup volume on the storage host separately. Set a low-space alert early enough to act before the next scheduled backup.

```bash
df -h /var/backups/caw
sudo du -sh /var/backups/caw
```

Choose a retention schedule that fits your recovery needs and available space. For example, keep daily backups for 14 days and one per week for eight weeks. Keep several recovery points. Keep the most recent archive that passed an actual restore drill, even if it has aged out of the schedule, until a newer archive passes a restore drill.

1. Pause the timer and wait for any running or queued backup to finish using the checks in [Clean up an interrupted backup](#clean-up-an-interrupted-backup). Make sure no manual backup, transfer, or restore is using the archives you plan to remove.
2. List only completed local archives for the database you are cleaning up. This example matches the guide's UTC filename format for `caw_default`. Substitute your database name and escape any regular-expression metacharacters in it.

   ```bash
   sudo find /var/backups/caw -regextype posix-extended -maxdepth 1 -type f \
     -regex '/var/backups/caw/caw_default-[0-9]{8}T[0-9]{15}Z\.dump' -print
   ```

3. Review the paths against your retention schedule and restore records. Confirm that the remaining local archives and off-host copies cover the recovery points you intend to keep. Delete only a reviewed, expired archive by its exact path. Replace the timestamp below with the timestamp from that path.

   ```bash
   sudo rm -- /var/backups/caw/caw_default-REPLACE_WITH_TIMESTAMP.dump
   ```

4. Apply the same review on the storage host before removing an expired copy. A published off-host backup consists of `archive.dump.gpg` and its matching `archive.sha256`. Keep or remove them together. Leave hidden `.caw-dump.*` files and `.partial` directories out of this retention cleanup.
5. Recheck the remaining archives and disk usage. Start the timer again if it was running before cleanup.

## Keep an encrypted copy on another host

Use a GnuPG key with an encryption-capable subkey on the storage host. Keep the secret key only on the storage host for this workflow. Copy the public key to the source node. Before using it, compare the full GnuPG fingerprint with the fingerprint obtained from the storage host through a trusted channel.

On the storage host, export the public key and prepare a private backup directory:

```bash
recipient=REPLACE_WITH_GPG_FINGERPRINT
gpg --armor --export "$recipient" > caw-backup-recipient.asc
test -s caw-backup-recipient.asc
install -d -m 0700 "$HOME/caw-backups"
```

On the source node, inspect the copied public key before importing it:

```bash
gpg --show-keys --fingerprint ./caw-backup-recipient.asc
gpg --import ./caw-backup-recipient.asc
```

Use the verified fingerprint and a completed archive for the transfer. Configure SSH access and verify the storage host's SSH host key before running this example. The temporary directory holds the encrypted archive and the SHA-256 of the original plaintext archive. The storage host exposes the new backup set after both files arrive. [OpenSSH host-key checking](https://man.openbsd.org/ssh_config#StrictHostKeyChecking)

```bash
(
  set -euo pipefail
  umask 077
  archive=/var/backups/caw/caw_default-REPLACE_WITH_TIMESTAMP.dump
  recipient=REPLACE_WITH_VERIFIED_GPG_FINGERPRINT
  storage=backup@caw-backup.example
  bundle=caw-$(date -u +%Y%m%dT%H%M%S%NZ)
  stage=$(mktemp -d)
  trap 'rm -f -- "$stage/archive.dump.gpg" "$stage/archive.sha256"; rmdir -- "$stage"' EXIT

  sudo sha256sum -- "$archive" | awk '{print $1}' > "$stage/archive.sha256"
  sudo cat -- "$archive" | gpg --batch --trust-model always --recipient "$recipient" \
    --output "$stage/archive.dump.gpg" --encrypt

  ssh -o StrictHostKeyChecking=yes "$storage" "umask 077; mkdir -- caw-backups/.$bundle.partial"
  scp -p -o StrictHostKeyChecking=yes "$stage/archive.dump.gpg" "$stage/archive.sha256" \
    "$storage:caw-backups/.$bundle.partial/"
  ssh -o StrictHostKeyChecking=yes "$storage" \
    "mv -T -- caw-backups/.$bundle.partial caw-backups/$bundle"
  printf 'Stored backup set %s\n' "$bundle"
)
```

### Retry an interrupted transfer

An interrupted SSH transfer can leave a hidden `.caw-*.partial` directory. Keep it out of the restore candidates, even if it contains both filenames. On the source node, rerun the transfer example with the same completed source archive. It generates a fresh bundle name and uploads both files to a new `.partial` directory. Once SCP succeeds, the final SSH command renames that directory to publish the backup set. The previous completed sets remain available while the transfer runs.

On the storage host, list completed sets by their published name and the presence of both files:

```bash
for bundle in "$HOME"/caw-backups/caw-*/; do
  if [ -f "$bundle/archive.dump.gpg" ] && [ -f "$bundle/archive.sha256" ]; then
    printf '%s\n' "${bundle%/}"
  fi
done
```

### Rehearse an off-host restore

For the recovery rehearsal, power off the isolated source node. On the storage host, select a completed backup set and decrypt it with the storage account's GnuPG key. The SHA-256 check must succeed before restoring into an empty database on the recovery host.

```bash
(
  set -euo pipefail
  umask 077
  bundle="$HOME/caw-backups/REPLACE_WITH_BACKUP_SET"
  restore_db=caw_offsite_restore_check
  scratch=$(mktemp -d)
  trap 'rm -f -- "$scratch/archive.dump"; rmdir -- "$scratch"' EXIT

  gpg --output "$scratch/archive.dump" --decrypt "$bundle/archive.dump.gpg"
  read -r expected < "$bundle/archive.sha256"
  printf '%s  %s\n' "$expected" "$scratch/archive.dump" | sha256sum --check

  sudo -u postgres createdb --template=template0 "$restore_db"
  sudo -u postgres pg_restore --exit-on-error --single-transaction \
    --no-owner --no-privileges --dbname="$restore_db" < "$scratch/archive.dump"
)
```

Use the checklist in [Restore into a separate database](#restore-into-a-separate-database) to compare the restored data and test the recovery API.

### Retry after a failed database restore

If `pg_restore` fails after decryption and SHA-256 verification, record the exit status and the first error from the restore log. The restore example uses `--exit-on-error --single-transaction`, so PostgreSQL rolls back the restore on error. The database created by `createdb` still exists because it was created separately.

Connect to the failed target as an administrator and check that its schema and data match the pre-restore state. For an initially empty database, confirm that no CAW tables were added. For example, run the following in `psql` connected to the failed target:

```sql
SELECT schemaname, tablename
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
```

Resolve the cause of the failure. Run the off-host restore example again with the same `bundle` and a new, unused `restore_db` name. Decrypt the same archive again, verify it against its own `archive.sha256`, and let the example create a separate empty database and restore into it. Check that `pg_restore` exits with status 0 and that a known post and its author profile match the backup.

### Fall back to the previous backup

If GnuPG cannot decrypt the latest backup or the SHA-256 check fails, stop that restore. The script exits before creating the restore database or running `pg_restore`. Keep the failed bundle for diagnosis and use the list of completed sets above to select the previous published backup.

Run the restore example again with `bundle` set to the previous backup directory and `restore_db` set to a new, unused database name. Decrypt that bundle and verify its dump against its own `archive.sha256`. Restore into the separate database only after both checks succeed. If the previous set also fails either check, stop and select an older completed set if available. Compare the restored posts, profiles, and balances with their expected values at the time of the selected backup.

## Restore into a separate database

Pick a completed archive that you control. Use a new database name on an isolated PostgreSQL instance for the rehearsal. The example assumes the dump is root-readable and the local PostgreSQL superuser is `postgres`.

```bash
(
  set -euo pipefail
  archive=/var/backups/caw/caw_default-REPLACE_WITH_TIMESTAMP.dump
  restore_db=caw_backup_restore_check

  sudo pg_restore --list "$archive" >/dev/null
  sudo -u postgres createdb --template=template0 "$restore_db"
  sudo bash -c '
    exec /usr/sbin/runuser -u postgres -- /usr/bin/pg_restore \
      --exit-on-error --single-transaction --no-owner --no-privileges \
      --dbname="$2" < "$1"
  ' bash "$archive" "$restore_db"
)
```

Run the block as a unit. If the archive check fails, stop and select a completed archive that passes the check. If database creation fails because the name is already in use, choose a new, unused name and rerun the entire block. For other creation errors, resolve the reported error before retrying. Continue to the verification checklist only after the block exits successfully.

This restores the archive in one transaction into the empty database. Database roles and server configuration come from the destination. Grant the rehearsal API role access to the restored database separately. [PostgreSQL pg_restore documentation](https://www.postgresql.org/docs/16/app-pgrestore.html)

1. Compare representative posts, profiles, balances, and completed migration records with the expected state **at the time of the selected backup**.
2. Follow the steps below to start a recovery API and verify a restored post.

### Start the recovery API

Keep the source node powered off for the off-host rehearsal. On the isolated recovery host, use the same CAW revision and contract configuration as the source at the time of the backup. Query the restored database as an administrator to find the saved contract epoch:

```sql
SELECT value #>> '{}' AS contract_epoch
FROM public."ChainData"
WHERE key = 'deployed-contract-epoch';
```

Compare the saved epoch with the effective CawProfile address (`CAW_NAMES_ADDRESS`) for the recovery API. If the value is missing or differs, stop and verify the backup and deployment configuration. Keep the CAW startup check enabled.

In a `psql` session as a PostgreSQL administrator connected to the restored database, create a dedicated login and grant only the access needed to read it. The example uses `caw_backup_restore_check`; substitute the name of your restored database.

```sql
CREATE ROLE caw_recovery_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password caw_recovery_reader
ALTER ROLE caw_recovery_reader IN DATABASE caw_backup_restore_check
  SET default_transaction_read_only = on;
REVOKE ALL ON DATABASE caw_backup_restore_check FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE caw_backup_restore_check TO caw_recovery_reader;
GRANT USAGE ON SCHEMA public TO caw_recovery_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO caw_recovery_reader;
```

Start CAW under its service account with a separate `config.json` containing only the Api service. Set `DATABASE_URL` to the restored database using `caw_recovery_reader` and its password. Launch `programs/start.ts` using the installed CAW service command, with its working directory set to the directory containing the recovery `config.json`. Set `BIND_HOST=127.0.0.1` and keep any required services such as Redis local to the recovery environment.

```json
[
  { "service": "Api", "config": { "port": 25491 } }
]
```

Check that both endpoints return HTTP 200. Replace the post ID with one from the selected backup, then compare the response's `caw.content` and `caw.user` with the expected text and author at backup time.

```bash
curl --fail --show-error http://127.0.0.1:25491/api/health
curl --fail --show-error http://127.0.0.1:25491/api/caws/REPLACE_WITH_POST_ID
```
