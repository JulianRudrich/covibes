# Runbook

> Started with spec 35a on 2026-11-30: backups and restores of an instance run with `deploy/compose.yaml`. Spec 35b added the monitor and the incidents it reports. The commands are explained in `deploy/README.md`; this file says when to use them. All commands run in `deploy/` on the server.

## Rules
- **The passphrase lives outside the server.** `BACKUP_PASSPHRASE` and a copy of `deploy/.env` are kept in the owner's password manager. Without the passphrase no backup can be restored, and nobody can recover it.
- **One instance writes to one backup location.** A copy for a restore drill or an investigation never gets the write key of the production bucket, only a read-only key. A restored copy that archives into the production repositories would mix its timeline with the real one.
- **A copy never reports as production.** It gets neither `OPERATOR_EMAIL` nor the heartbeat URLs of production. Its heartbeats would tell the outside monitor that production is fine while it is down.
- **After a restore on a new server, the old server stays off** until its volumes are deleted.
- **A restore resets the whole instance.** Everything written after the target is lost for everyone. When only a few things went wrong, consider repairing them by hand instead.
- **Planned work starts with `docker compose stop monitor`.** Otherwise stopping services on purpose sends alerts. `docker compose up -d` starts everything again.

## Alerts
The monitor mails `OPERATOR_EMAIL` and stops its heartbeat while an alert is open. Each mail names the section below.

| Mail | Section |
|---|---|
| Critical: The instance does not answer / is not ready | [The instance is not ready](#the-instance-is-not-ready) |
| Warning: AI calls fail | [AI calls fail](#ai-calls-fail) |
| Warning: Jobs are waiting | [Jobs wait or fail](#jobs-wait-or-fail) |
| Warning: 80 % of the AI budget … is committed | [The AI budget is nearly used up](#the-ai-budget-is-nearly-used-up) |
| Errors: … kinds since … | [Errors were reported](#errors-were-reported) |
| Critical: The backups are unhealthy / The backup service has not reported its health | [The backups are unhealthy](#the-backups-are-unhealthy) |
| Warning or critical: The disk is filling up | [The disk fills up](#the-disk-fills-up) |
| none, but the outside monitor says the heartbeat stopped | [The heartbeat stopped](#the-heartbeat-stopped) |

`docker compose exec monitor node dist/monitor.js status` lists the open alerts, `docker compose logs monitor` what the monitor saw.

## Routine
| When | What |
|---|---|
| continuously | the outside monitor: the monitor's heartbeat (`MONITOR_HEARTBEAT_URL`) with a grace period of 10 minutes, and an HTTP check of `https://<domain>/ready` every minute |
| weekly | `docker compose exec monitor node dist/monitor.js status`: no open alerts. `docker compose exec backup covibes-backup status`: no `problems`, a passed check from the last seven days, backups in every repository younger than a day |
| monthly | free space on the server (`df -h`) and the size of the backups (`docker system df -v`, volume `covibes_backups`) |
| quarterly | a restore drill, see below, and `docker compose exec monitor node dist/monitor.js test` to see that alerts still arrive; the drill's date, duration and findings go into the session notes of `progress-tracker.md` |

## Restore drill
1. On a separate machine, not the server, check out the repository and use a copy of `deploy/.env`. In the copy:
   - replace `BACKUP_S3_KEY` and `BACKUP_S3_SECRET` with a read-only key of the bucket
   - set `COVIBES_BIND=127.0.0.1`
   - empty `OPERATOR_EMAIL`, `MONITOR_HEARTBEAT_URL` and `BACKUP_HEARTBEAT_URL`
2. Follow "On a new server" in `deploy/README.md`: `docker compose build`, `docker compose run --rm restore latest`, `docker compose up -d`.
3. Check that the newest projects, messages and files are there: sign in through the development mailbox or a configured method, or query the database.
4. The backup service of the copy fails, because the key cannot write. That is intended.
5. `docker compose down -v` deletes the copy.

## The instance is not ready
The mail lists what failed. `curl -s http://127.0.0.1:3000/ready` shows the same from the server; `docker compose ps` shows which services run.

| What failed | Next steps |
|---|---|
| the app does not answer | `docker compose ps app` and `docker compose logs app`. A crash loop usually names a setting at the top of the log. After an update: `docker compose logs setup` for a failed migration. |
| database | `docker compose ps db` and `docker compose logs db`. A full disk stops PostgreSQL: see [The disk fills up](#the-disk-fills-up). |
| migrations | the database and the app's version do not match, usually because `setup` failed during an update: `docker compose logs setup`, fix the cause, then `docker compose up -d`. Never edit `schema_migrations` by hand. |
| worker | `docker compose ps worker` and `docker compose logs worker`. "another worker already owns this database" means a second worker runs against the same database, e.g. from another checkout; stop it. Otherwise `docker compose restart worker`. |
| collaboration | the app cannot store documents of the boards or the plan: `docker compose logs app` names the error, usually the database. Do not restart the app before the cause is clear: it keeps unsaved changes in memory and stores them once the database answers. |

## AI calls fail
The worker paused model calls after errors; mail, Git and everything without AI keep working.
1. `docker compose logs worker` shows the provider's error.
2. Common causes: the API key was revoked or has no credit (Claude Console), the provider has an outage (its status page), or a limit of the provider's account is reached.
3. After the fix nothing needs restarting: the next model call tries again and resolves the alert.

## Jobs wait or fail
**Waiting:** the worker does not keep up or hangs. `docker compose logs worker` shows what it works on; long agent runs are normal, a silent log for many minutes is not. `docker compose restart worker` hands the jobs over safely (spec 41).

**Failed for good** (listed in an errors mail): a job whose last attempt failed is not retried. Its task and reason are in the mail; `docker compose logs worker` has the full error. Mails and Git requests the job was to handle did not happen: tell the people concerned, or repeat the action in Covibes once the cause is fixed.

## The AI budget is nearly used up
80 % of `AI_LIMIT_INSTANCE_MONTH_USD` is committed for the month. At 100 % no model is called until the next month begins (UTC); people see that the AI pauses.
1. Look at the usage per project in Covibes (the project menu's usage) to see where it goes.
2. Decide: wait for the month to end, raise the limit in `deploy/.env` (then `docker compose up -d`), or lower the limits per project and person. The owner decides on more money.

## Errors were reported
The mail groups the errors: API requests that ended in an error 500, jobs that failed for good, and AI runs that failed for good.
- **Server errors:** `docker compose logs app` has the full stack at the time of the mail; `error_reports` keeps the kinds for 30 days (query in `deploy/README.md`, "Error reports"). One error in a while is a bug to fix with a spec; many of the same kind usually have one cause, e.g. a failing database.
- **Jobs:** see [Jobs wait or fail](#jobs-wait-or-fail).
- **AI runs:** the reason is the provider's or the run's error. People saw it in the chat. Many runs with the same reason: see [AI calls fail](#ai-calls-fail).

## The backups are unhealthy
`docker compose exec backup covibes-backup status` lists the problems. `docker compose logs backup` shows the events with their reasons.

| Problem | Next steps |
|---|---|
| the backup service has not reported its health | `docker compose ps backup`. A stopped service: `docker compose up -d backup`. A running one that does not report: `docker compose logs backup`, then `docker compose restart backup`. |
| no database backup newer than 26 hours | Read the reason of the last `backup_failed`. Common causes: the disk is full, the bucket cannot be reached or its key was revoked, the passphrase was changed. After the fix: `covibes-backup backup full`. |
| no files snapshot newer than an hour | Read the reason of the last `snapshot_failed`; the causes are the same. After the fix: `covibes-backup snapshot`. |
| WAL archiving fails since … | `docker compose logs db` shows the archive command's error. Archiving resumes on its own after the fix, and a full backup follows. PostgreSQL keeps up to 4 GiB of WAL meanwhile; beyond that pgBackRest drops WAL and point-in-time recovery has a gap until that full backup. |
| the last restore check failed | Take it seriously: the backups may not be restorable. The reason names the step. A failed restore or verification points to damage in a repository: `covibes-backup backup full`, then `covibes-backup check`. Missing files mean files the live database still refers to are missing in the live volume as well; find out why before anything is deleted. Different migrations happen when an update ran during the check; repeat the check. |
| the schedule has not finished a round | `docker compose logs backup`, then `docker compose restart backup` |
| the database does not answer | the database is down; see [The instance is not ready](#the-instance-is-not-ready) |

The commands in the table run as `docker compose exec backup covibes-backup …`.

## The disk fills up
1. `df -h` and `docker system df -v` show what grows.
2. The backups grow with `BACKUP_RETENTION_DAYS` and with the amount of changes. A shorter retention takes effect after the next backups.
3. Old images: `docker image prune`.
4. A larger disk is the lasting fix. The database keeps running while archiving fails, but every gap weakens the backups. At 0 % PostgreSQL stops.

## No alerts arrive
`docker compose exec monitor node dist/monitor.js test` sends a test mail and calls the heartbeat; `status` shows a failing delivery under `delivery`.
1. `OPERATOR_EMAIL`, `SMTP_URL` and `MAIL_FROM` must all be set; `docker compose logs monitor` says at the start whether mail is on.
2. A failing delivery names the SMTP server's error. The login mails of the instance use the same access and fail as well.
3. The spam folder: the sender is `MAIL_FROM`. With an own domain, SPF, DKIM and DMARC (spec 35d) keep the mails out of it.

## The heartbeat stopped
The outside monitor raises the alarm when the monitor's calls stop. Three causes:
- **An alert is open:** a mail about it should have arrived; `docker compose exec monitor node dist/monitor.js status` lists it.
- **Alerts cannot be sent:** see [No alerts arrive](#no-alerts-arrive).
- **The server, Docker or the monitor is down:** if the server cannot be reached at all, check it at the hosting provider. Otherwise `docker compose ps` and `docker compose up -d`.

When the HTTP check of `/ready` fails but the heartbeat goes on, the instance runs and the way in is broken: DNS, the web server or its certificate.

## Something was deleted or broken by mistake
1. Find the last good moment: from the history of the board, the chat or the people involved. Write it with its time zone.
2. If some newer data must survive, export it first, e.g. with `pg_dump` of the tables concerned.
3. Tell the users that Covibes is down for a few minutes and goes back to that moment.
4. `docker compose stop monitor app worker backup db`, `docker compose run --rm restore '<moment>'`, `docker compose up -d`.
5. Check the result, then tell the users what was reset.

## The server is lost
1. Make sure the old server stays off.
2. Set up a new server and follow "On a new server" in `deploy/README.md`.
3. Point the domain at the new server and check that the web server forwards to it.
4. Watch `docker compose exec backup covibes-backup status` until the new full backups and the check have passed, and see that the outside monitor receives the heartbeat again.
