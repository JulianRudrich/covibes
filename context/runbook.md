# Runbook

> Started with spec 35a on 2026-11-30: backups and restores of an instance run with `deploy/compose.yaml`. Spec 35b adds the monitoring of the application and its incidents. The commands are explained in `deploy/README.md`; this file says when to use them. All commands run in `deploy/` on the server.

## Rules
- **The passphrase lives outside the server.** `BACKUP_PASSPHRASE` and a copy of `deploy/.env` are kept in the owner's password manager. Without the passphrase no backup can be restored, and nobody can recover it.
- **One instance writes to one backup location.** A copy for a restore drill or an investigation never gets the write key of the production bucket, only a read-only key. A restored copy that archives into the production repositories would mix its timeline with the real one.
- **After a restore on a new server, the old server stays off** until its volumes are deleted.
- **A restore resets the whole instance.** Everything written after the target is lost for everyone. When only a few things went wrong, consider repairing them by hand instead.

## Routine
| When | What |
|---|---|
| continuously | the heartbeat monitor (`BACKUP_HEARTBEAT_URL`) with a grace period of an hour |
| weekly | `docker compose exec backup covibes-backup status`: no `problems`, a passed check from the last seven days, backups in every repository younger than a day |
| monthly | free space on the server (`df -h`) and the size of the backups (`docker system df -v`, volume `covibes_backups`) |
| quarterly | a restore drill, see below; its date, duration and findings go into the session notes of `progress-tracker.md` |

## Restore drill
1. On a separate machine, not the server, check out the repository and use a copy of `deploy/.env`. In the copy, replace `BACKUP_S3_KEY` and `BACKUP_S3_SECRET` with a read-only key of the bucket, and set `COVIBES_BIND=127.0.0.1`.
2. Follow "On a new server" in `deploy/README.md`: `docker compose build`, `docker compose run --rm restore latest`, `docker compose up -d`.
3. Check that the newest projects, messages and files are there: sign in through the development mailbox or a configured method, or query the database.
4. The backup service of the copy fails, because the key cannot write. That is intended.
5. `docker compose down -v` deletes the copy.

## The heartbeat stopped or `backup` is unhealthy
`docker compose exec backup covibes-backup status` lists the problems. `docker compose logs backup` shows the events with their reasons.

| Problem | Next steps |
|---|---|
| no database backup newer than 26 hours | Read the reason of the last `backup_failed`. Common causes: the disk is full, the bucket cannot be reached or its key was revoked, the passphrase was changed. After the fix: `covibes-backup backup full`. |
| no files snapshot newer than an hour | Read the reason of the last `snapshot_failed`; the causes are the same. After the fix: `covibes-backup snapshot`. |
| WAL archiving fails since … | `docker compose logs db` shows the archive command's error. Archiving resumes on its own after the fix, and a full backup follows. PostgreSQL keeps up to 4 GiB of WAL meanwhile; beyond that pgBackRest drops WAL and point-in-time recovery has a gap until that full backup. |
| the last restore check failed | Take it seriously: the backups may not be restorable. The reason names the step. A failed restore or verification points to damage in a repository: `covibes-backup backup full`, then `covibes-backup check`. Missing files mean files the live database still refers to are missing in the live volume as well; find out why before anything is deleted. Different migrations happen when an update ran during the check; repeat the check. |
| the schedule has not finished a round | `docker compose logs backup`, then `docker compose restart backup` |
| the database does not answer | the database is down; this is an incident of its own |

## Something was deleted or broken by mistake
1. Find the last good moment: from the history of the board, the chat or the people involved. Write it with its time zone.
2. If some newer data must survive, export it first, e.g. with `pg_dump` of the tables concerned.
3. Tell the users that Covibes is down for a few minutes and goes back to that moment.
4. `docker compose stop app worker backup db`, `docker compose run --rm restore '<moment>'`, `docker compose up -d`.
5. Check the result, then tell the users what was reset.

## The server is lost
1. Make sure the old server stays off.
2. Set up a new server and follow "On a new server" in `deploy/README.md`.
3. Point the domain at the new server and check that the web server forwards to it.
4. Watch `docker compose exec backup covibes-backup status` until the new full backups and the check have passed.

## The disk fills up
1. `df -h` and `docker system df -v` show what grows.
2. The backups grow with `BACKUP_RETENTION_DAYS` and with the amount of changes. A shorter retention takes effect after the next backups.
3. Old images: `docker image prune`.
4. A larger disk is the lasting fix. The database keeps running while archiving fails, but every gap weakens the backups.
