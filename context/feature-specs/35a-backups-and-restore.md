# 35a Backups with Point-in-Time Recovery and a Tested Restore

> **Worked out on 2026-11-30.** First part of the launch preparation (spec 35). The owner agreed on 2026-11-30 to the proposed split: the coding agent takes the source parts of spec 35 while the open M8 pull requests continue separately. The closed beta runs with the Docker setup of spec 02b on a server in an EU region (owner decision, 2026-10-24); this part makes its data recoverable.

## Goal
- The database of an instance can be restored to any moment of the last 14 days, not only to the last nightly dump. If the server itself is lost, about a minute of changes is lost at most, as long as a copy off the server is configured.
- Backups run on their own inside the Compose deployment. There is no cron job on the host and no manual step after the first start.
- The uploaded files are backed up with the same reach, so a restored database finds the files it refers to.
- Backups are encrypted, kept in a volume on the server and, once configured, in an S3-compatible bucket off the server.
- Every week a backup is restored next to the running database, started and checked. The result shows in the health of the backup service, in the log and through an optional heartbeat.
- Restoring to the latest state or to a point in time is a short documented sequence of commands. The runbook (`context/runbook.md`) starts with it.

## Roles
| Who | Does what |
|---|---|
| **Owner** | decides the retention and where the copy off the server lies (with the hosting, spec 35e), keeps the backup passphrase outside the server |
| **Operator** | sets the passphrase and optionally the bucket, watches the heartbeat, runs restores |
| **Coding agent** | database image, backup service, restore commands, the test in CI, guide and runbook |

## Design decisions
- **pgBackRest for the database.** Continuous WAL archiving plus base backups give point-in-time recovery. pgBackRest (MIT) comes from the PostgreSQL project's own package repository, which the official image already uses. It encrypts, compresses, keeps a retention, verifies and writes to local disks and S3-compatible storage. Considered and not chosen:
  - PostgreSQL's own `pg_basebackup` with an archive command needs no extra package, but retention, encryption, verification and the copy off the server would be our own code.
  - WAL-G offers much the same, but is a separately downloaded binary and less common with local repositories.
- **restic for uploaded files.** Files are written once and named by UUID keys (invariant 8). restic (BSD-2-Clause, from Debian) keeps encrypted, deduplicated snapshots in the same places as the database, with a retention and integrity checks.
  - A snapshot is taken every 15 minutes.
  - A restore to a point in time adds the files of the snapshots just before and just after it. A file the restored database refers to is then back, unless it was both uploaded and deleted between two snapshots.
- **One image for database and backups.** `deploy/postgres/Dockerfile` builds on `postgres:18` and adds pgBackRest, restic, `curl`, `jq` and the script `covibes-backup`. The `db` service hands every WAL segment to pgBackRest and switches to a new segment at least every 60 seconds (`archive_timeout`).
- **A `backup` service runs the schedule** from the same image. It shares the data directory (read-only), the socket directory, the files (read-only) and the backup volume with the database. The service is not reachable from outside and has no port.
- **The schedule follows the repository, not a clock.** Every 15 minutes the service checks what the repositories hold and does what is due. A restart loses nothing.
  - a full backup weekly, or after a restore
  - a differential backup daily
  - a files snapshot every round
  - the restore check and the verification of the repositories weekly, and once after the first full backup
  - pruning of the file snapshots daily
- **Retention by time.** `BACKUP_RETENTION_DAYS` (default 14) applies to both tools, so every moment inside the window can be restored. pgBackRest removes WAL only together with the backups that need it.
- **One passphrase encrypts everything.** `BACKUP_PASSPHRASE` encrypts both repositories: pgBackRest with `aes-256-cbc`, restic with its own encryption. Without it nothing can be restored, so it is kept outside the server as well. The deployment does not start without it.
- **A copy off the server is optional and comes from the same tools.** `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION`, `BACKUP_S3_BUCKET`, `BACKUP_S3_KEY` and `BACKUP_S3_SECRET` turn it on, optionally with `BACKUP_S3_PATH` (default `/covibes`), `BACKUP_S3_URI_STYLE` (`host` or `path`) and `BACKUP_S3_CA_FILE` for a bucket whose certificate does not come from a public authority.
  - The database goes into pgBackRest's second repository, which receives every WAL segment as well. The files go into a second restic repository in the same bucket.
  - The local repositories stay, for fast restores.
  - Without a bucket the service says so in its status and log. The runbook asks for one in production.
- **A failing archive does not stop the database.** Archiving is asynchronous, with `archive-push-queue-max` at 4 GiB. If WAL cannot be stored, PostgreSQL keeps it up to that size and then pgBackRest drops it. The database keeps running and point-in-time recovery has a gap until the next full backup. The service reports the failure and takes a full backup once archiving works again.
- **The weekly restore check** restores the newest backup with all archived WAL into a scratch directory inside the backup container. It starts that copy with archiving off and without network, waits until recovery has finished, and checks it:
  - Every table of every database can be read completely. Data checksums are on by default in PostgreSQL 18, so this finds damaged pages.
  - The migration ledger (`public.schema_migrations`) matches the live database by name and checksum. Migrations the live database applied less than ten minutes before the check may be missing from the copy.
  - Every file key the restored database refers to is in a files snapshot taken after the restore. These are the `storage_key` columns of the `public` tables, except the cleanup queue `file_cleanup`. Keys the live database no longer refers to do not count.

  It runs against each configured repository. Then the copy is stopped and removed. pgBackRest's `verify` and `restic check` with a tenth of the data read complete it.
- **Health, log and heartbeat.**
  - `covibes-backup health` is the service's Docker health check. It is unhealthy when the newest database backup in any configured repository is older than 26 hours or the newest files snapshot is older than an hour. The same holds while WAL archiving fails and when the last restore check failed.
  - The service logs one JSON line per event, without secrets, like `ai_budget_warning`: `backup_succeeded`, `backup_failed`, `snapshot_failed`, `archive_failing`, `restore_check_passed`, `restore_check_failed`, `offsite_missing`.
  - An optional `BACKUP_HEARTBEAT_URL` is called after every round in which the service is healthy. A monitor that waits for these calls (healthchecks.io, Uptime Kuma's push monitor and similar) raises the alarm when they stop.
- **Restores are explicit and whole.** `docker compose run --rm restore latest` or `docker compose run --rm restore '2026-11-30 14:05:00+01'` restores the database with `--delta` and adds missing files. It never deletes files, and it refuses while the database runs.
  - It restores from the local repositories, or from the bucket when they hold no backup or `--from offsite` asks for it.
  - Afterwards the database starts on a new timeline. The backup service takes a new full backup into every repository.
- **Existing instances.** The update builds the new database image, adds the `backup` service and the volumes `backups` and `pg-run`, and needs `BACKUP_PASSPHRASE`. `pg_dump` stays in the guide as an export, e.g. for moving to another PostgreSQL, not as the backup.

## Implementation
### Database image (`deploy/postgres/`)
- `Dockerfile`: based on `postgres:18`. It installs `pgbackrest`, `restic`, `curl` and `jq` without recommended packages, copies `covibes-backup` to `/usr/local/bin` and prepares the spool and lock directories for the user `postgres`.
- `covibes-backup` (bash, checked with ShellCheck): reads every setting from the environment and maps it to pgBackRest's `PGBACKREST_*` variables and restic's variables. Commands:
  - `database postgres …`: the database's entry point. It sets the variables and starts the image's own entry point, so the archive and restore commands find them.
  - `run`: the schedule; `round`: one round of it now
  - `backup full|diff`, `snapshot`, `check`: what the schedule does, also by hand through `docker compose exec backup …`
  - `status`: JSON with the newest backups, snapshots, checks and the archive state
  - `health`: exit code and reason for Docker
  - `restore latest|<time> [--from local|offsite]`
  - `pgbackrest …` and `restic local|offsite …`: the tools with these settings, for inspection
- The schedule keeps its state (last check, requested full backup) in the backup volume. Everything else is read from the repositories.

### Compose (`deploy/compose.yaml`)
- `db`: built from `deploy/postgres` as `covibes-postgres:latest`. It starts through `covibes-backup database` with an init process, so pgBackRest's background archiver never becomes a child of PostgreSQL. It runs PostgreSQL with `archive_mode=on`, `archive_command='pgbackrest --stanza=covibes archive-push %p'` and `archive_timeout=60`, and mounts `backups` and `pg-run`.
- `backup`: the same image as user `postgres` with `covibes-backup run`. It mounts `db-data` (read-only), `pg-run`, `backups` and `files-data` (read-only), starts once the database is healthy and has a health check with a start period long enough for the first full backup.
- `restore`: the same image in the profile `restore`, so `up` does not start it. It mounts `db-data`, `files-data` and `backups` writable and `pg-run` to see whether the database runs.
- The backup settings are one shared block, used by all three.

### Settings (`deploy/.env.example`)
- `BACKUP_PASSPHRASE` (required), `BACKUP_RETENTION_DAYS`, `BACKUP_S3_*`, `BACKUP_HEARTBEAT_URL`, each explained

### Test (`deploy/test/` and `.github/workflows/backup.yml`)
- `backup-test.sh` runs the whole deployment with a test environment. `compose.test.yaml` adds a receiver for the heartbeat and a local S3 server over TLS (VersityGW, Apache-2.0, only in the test). The script:
  1. checks that the deployment does not start without `BACKUP_PASSPHRASE`
  2. waits for the first full backup and the first restore check
  3. checks that a change reaches the archive within about a minute without help
  4. writes rows A and a file, takes a snapshot and notes the time; then writes rows B, deletes the file and takes another snapshot
  5. restores to the noted time: A and the file are back, B is not
  6. runs the restore check and checks that a healthy round calls the heartbeat
  7. breaks the check on purpose with a file key that has no file. It expects a failed check, an unhealthy service and no heartbeat, then repairs it.
  8. loses the data, file and backup volumes and restores the latest state from the bucket alone
- The workflow runs the script on pull requests and pushes that touch `deploy/`, the `Dockerfile`, the migrations or itself, weekly, and by hand. The Lint workflow checks the scripts with ShellCheck.

### Documentation
- `deploy/README.md`: what runs and where, the settings, the bucket, checking the backups, restoring to the latest state, to a point in time and on a new server, the export with `pg_dump`, and the update of an existing instance
- `context/runbook.md` (new): where the passphrase and the bucket's access are kept; the daily and weekly look; what to do when the check fails, the archive fails or the disk fills; a restore drill every quarter. Spec 35b adds the monitoring and incidents.
- `architecture.md`: the backup service in "Environments and deployment"

## Out of scope
- monitoring of the application, uptime checks and alerting rules beyond the backups, the rest of the runbook (35b)
- `staging` (35c)
- choosing the bucket's provider and region (35e, with the hosting)
- restoring a single project or a single file into a running instance; a restore always covers the whole instance
- PostgreSQL major upgrades (pgBackRest's `stanza-upgrade`), described when an upgrade comes

## Dependencies
- Specs 02a, 02b, 20a (files), 41 (readiness), 43 (file cleanup)
- Debian and PostgreSQL packages in the image: `pgbackrest` 2.60 (MIT), `restic` 0.18 (BSD-2-Clause), `curl`, `jq` (MIT)
- In the test only: VersityGW (Apache-2.0) as the S3 server

## Checklist
- [x] The images build. `docker compose up -d --build` starts database, setup, app, worker and backup, and the first full backup and files snapshot are taken without a manual step; the backup service turns healthy.
- [x] WAL reaches the repositories continuously: a change is archived within about a minute, in both repositories when a bucket is configured.
- [x] A restore to a point in time brings back exactly that moment: rows written before it are there, rows written after it are not, and a file deleted after it is back.
- [x] After losing the data, file and backup volumes, the latest state comes back from the bucket alone.
- [x] The restore check passes on a healthy instance. With a referenced file that is not in the backup it fails, logs `restore_check_failed` and turns the service unhealthy.
- [x] Without `BACKUP_PASSPHRASE` the deployment does not start and names the variable.
- [x] The heartbeat is called after a healthy round and not while the service is unhealthy.
- [x] The guide and the runbook are enough to restore without further questions.
- [x] The backup workflow passes in CI. ShellCheck, `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm test`, `pnpm db:types:check` and `pnpm build` pass, and `progress-tracker.md` is updated.

## Implementation notes (2026-11-30)
- **An entry point instead of a wrapper around pgBackRest.** pgBackRest refuses an `archive_command` that does not call `pgbackrest` itself (error 068). So the database starts through `covibes-backup database`, which exports the settings before the image's own entry point, and PostgreSQL's archive and restore commands call `pgbackrest` directly.
- **An init process for the database.** With asynchronous archiving, pgBackRest's background process detaches. In the container PostgreSQL was process 1, adopted it, and took its exit for a crashed child: it restarted every connection. `init: true` lets the init process adopt it.
- **pgBackRest runs as root only for `restore`.** The restore command therefore asks for the repository's backups as `postgres`. restic restores the files as root and hands them to the owner of the files volume (the app's user on a new volume).
- **Recovery reads from one repository.** A restore writes the `restore_command` with `--repo`, so WAL comes from the repository the backup came from, e.g. from the bucket alone after the local backups were lost. The restore check does the same for each repository and turns archiving off in its copy.
- **First start without a false alarm.** Archiving fails until pgBackRest's repositories exist. After creating them, the service runs `pgbackrest check`, which archives the waiting segments before the first round.
- **Commands run by hand report on their terminal.** Events of `docker compose exec backup covibes-backup …` go to that terminal, those of the schedule to the service's log.
- **Restores take no lock in the files repository,** so a restore drill works with a read-only key of the bucket.
- **Harmless warning.** During restores pgBackRest warns that a file in the data directory belongs to group `root` ("mapped to current group"); the image's entry point creates it, and the restore maps it to `postgres`.
- **Verification.**
  - Locally with Docker 29 and Compose 5.7, the whole deployment and `deploy/test/backup-test.sh --no-offsite` passed. This environment needs its proxy inside image builds, so both images were built from local base images that only add the proxy's certificate; they are not part of the repository.
  - Starting the S3 test server's image was not allowed in this environment. The bucket part therefore ran only in CI, where the whole script passed on the first run: backups, snapshots and the restore check in both repositories, and the restore after losing every volume came from the bucket alone.
  - CI (all seven checks), Lint (with the new ShellCheck job) and the Backup workflow pass on the branch. `pnpm lint`, `pnpm typecheck` and `pnpm format:check` pass locally. The change touches no application code, so tests, database types and builds ran in CI.
