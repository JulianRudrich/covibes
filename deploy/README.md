# Running Covibes with Docker

This guide covers running a private Covibes instance on your own server (spec 02b).

## What runs

| Service | Purpose |
|---|---|
| `db` | PostgreSQL 18. Data lives in the volume `covibes_db-data`; the port is not published. |
| `setup` | Runs once before every start: creates the database roles or updates their passwords and applies new migrations. Only this service knows the superuser password. |
| `app` | Covibes: web app, API and WebSockets on **one** port (default `127.0.0.1:3000`). |
| `worker` | Agent runs: takes jobs from the queue, calls Claude and streams the answers into the chat. It draws on boards through the app, with the shared `INTERNAL_TOKEN`. |
| `backup` | Backups of database and uploaded files, see [Backups](#backups). It has no port. |
| `restore` | Restores database and files; only started by hand, see [Restoring](#restoring). |
| `monitor` | Tells the operator by mail when something goes wrong, see [Monitoring](#monitoring). It has no port. |

Uploaded files live in the volume `covibes_files-data`, which `app` and `worker` share (`FILES_DIR=/data/files`). The backups lie in `covibes_backups`; `covibes_pg-run` holds the database's socket for the backup service. `covibes_monitor-data` keeps what the monitor has reported.

Put a web server with HTTPS in front of it that forwards everything to `127.0.0.1:3000`, including WebSockets.

## Requirements
- a Linux server with Docker Engine and the Compose plugin
- a web server with HTTPS and a (sub)domain, e.g. `covibes.example.org`
- a copy of the Covibes repository
- a sign-in method, see below: SMTP access or a GitLab OAuth application

## First start

```bash
git clone <repository-url> covibes
cd covibes/deploy
cp .env.example .env
chmod 600 .env
```

Fill in `.env`:
- `APP_URL`: the public address, exactly as Covibes is opened in the browser, e.g. `https://covibes.example.org` (no trailing `/`)
- `BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `COVIBES_ADMIN_PASSWORD`, `COVIBES_APP_PASSWORD`, `INTERNAL_TOKEN`: each generated with `openssl rand -hex 32`
- `BACKUP_PASSPHRASE`: generated the same way; it encrypts the backups. Keep a copy outside the server, e.g. in a password manager: without it no backup can be restored. A bucket for a copy off the server is recommended as well, see [Backups](#backups).
- `OPERATOR_EMAIL`: who receives the alerts of the monitor, and recommended `MONITOR_HEARTBEAT_URL`, see [Monitoring](#monitoring). Alerts are sent through the SMTP access of the next section.
- `ANTHROPIC_API_KEY`: an API key from the Claude Console for the agents. Other people use this instance, so a personal Claude subscription must not be used here; set a monthly spending limit in the Console.
- optionally `AI_LIMIT_PROJECT_MONTH_USD` and `AI_LIMIT_USER_DAY_USD`: what one project may cost in a calendar month and one person in a day, as estimated costs in USD. Without them a project stops at 100 and a person at 15; at a limit only the AI pauses. They guard against abuse and do not replace the spending limit in the Console.
- at least one sign-in method, see the next section

Then start:

```bash
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:3000/health    # {"status":"ok"}
```

The first build takes a few minutes.

## Sign-in
Covibes only starts when at least one of the two methods is configured.

**Login link by email (SMTP):** Covibes sends a link that is valid for 10 minutes.
- `SMTP_URL=smtps://user:password@mail.example.org:465` (port 587 with STARTTLS: `smtp://…:587`)
- URL-encode special characters in user or password; `@` becomes `%40`.
- `MAIL_FROM=Covibes <no-reply@example.org>`, an address the SMTP account may send from.
- The same access sends the notification mails (mentions, a changed role, what waits for someone). Without SMTP there are none; the notifications in the app work either way.

**Sign in with GitLab:**
1. Create an application on GitLab under *Preferences → Applications*.
2. Redirect URI: `<APP_URL>/api/auth/callback/gitlab`, scope: `read_user`
3. Enter `GITLAB_CLIENT_ID` and `GITLAB_CLIENT_SECRET`.

**Connecting repositories (optional):** everyone connects their own GitLab account, and owners pick the GitLab repository of a project with it.
1. Give the same application a second redirect URI, `<APP_URL>/api/git/callback`, and the scope `api` in addition.
2. Set `TOKEN_KEY` (generated like the other secrets). It seals the tokens of the accounts in the database. Keep it: with another key everyone has to connect again.

Signing in asks GitLab for `read_user` only; the scope `api` is asked for when someone connects their GitLab account.

After changing `.env`: `docker compose up -d`.

## Web server in front
Three things matter:
- forward WebSockets (real-time canvas under `/api/collab`)
- set `X-Forwarded-For` to the visitor's address
- use exactly the domain from `APP_URL`; Covibes only accepts WebSockets from that origin

**Caddy** handles HTTPS, WebSockets and `X-Forwarded-For` on its own:

```
covibes.example.org {
    reverse_proxy 127.0.0.1:3000
}
```

**nginx** (excerpt; configure the HTTPS certificate as usual):

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name covibes.example.org;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 1h;
    }
}
```

If the web server appends to an existing `X-Forwarded-For` chain, e.g. because another proxy sits in front of it, put that proxy's addresses into `TRUSTED_PROXIES`. Otherwise the sign-in rate limit counts all visitors together.

## Updates

```bash
cd covibes
git pull
cd deploy
docker compose up -d --build
```

`setup` applies new migrations automatically before the new version starts.

Since spec 35a the deployment needs `BACKUP_PASSPHRASE` in `.env` (see [First start](#first-start)); without it `docker compose` refuses to start and names the variable. The first `docker compose up -d --build` with it builds the database image, restarts PostgreSQL with WAL archiving and starts the backup service, which takes the first full backup within minutes.

Since spec 35b a `monitor` service runs as well; `setup` adds its table for the server's error reports. It needs no new setting, but set `OPERATOR_EMAIL` and `MONITOR_HEARTBEAT_URL` (see [Monitoring](#monitoring)), otherwise its alerts only reach `docker compose logs monitor`.

The security update in spec 39 separates login-link tokens from OAuth states
(Better Auth 1.7.7 and later). Email login links and GitLab sign-ins started before
this update cannot finish afterwards: request a new email link or start the
GitLab sign-in again. Existing sessions remain valid; this change needs no
database migration. See the [maintainer's advisory](https://github.com/better-auth/better-auth/security/advisories/GHSA-965c-763c-88jm).

## Worker ownership, recovery and readiness

Run exactly one `worker` and one `app` (collaboration owner) per database. A
worker holds a dedicated PostgreSQL advisory lock for its lifetime. A second
worker refuses to start and does not unlock the first worker's jobs. A worker
whose ownership connection is lost exits; after it stops or crashes, its
successor acquires the lock and recovers the abandoned queue locks. Do not use
`docker compose up --scale worker=…` or run two application replicas against the
same database.

The worker reserves separate concurrency slots for model calls and background
mail/repository work. Missing or invalid AI credentials do not stop those
background jobs. Production AI still requires `ANTHROPIC_API_KEY` and never
falls back to a personal subscription. Repeated provider failures pause new
model calls for at least a minute; quota reset times can extend the pause.

Use the endpoints for different purposes:

- `/health`: HTTP process liveness; it stays healthy during a database outage.
- `/ready`: bounded database/migration checks, a worker heartbeat newer than 45
  seconds, and collaboration store health. It returns 503 when an essential
  dependency is unavailable. AI can be reported as degraded while mail, Git and
  non-AI application functions remain ready. Queue count and oldest waiting age
  help distinguish a stopped worker from a slow model. The Docker image sets
  `MIGRATIONS_DIR` to its shipped migrations; their checksums must match the
  database. An empty migration directory is not ready.

Agent canvas commands are recorded before their mutation. The generated IDs,
operations and result survive a restart; an applied-command receipt and the
canvas change share one Yjs transaction. An explicit flush commits the document
and the tool's completion together in PostgreSQL. A resumed run reuses its
reply message and recorded operations. It rejects changed or additional
mutations during recovery; an interrupted non-canvas operation with an unknown
result also stops safely. The user checks the existing changes and sends a new
instruction for further work. This is not an exactly-once promise for arbitrary
third-party APIs; Git actions keep their existing provider reconciliation.

Browser synchronization means the live server has the update, not that it is
durable. The new UI must wait until the provider has no unsynced changes, then
call `POST /api/documents/flush` with `{ "documentName": "board:<id>" }` (or
`plan:<projectId>`). Only an authenticated member can flush a document. A 200
response matching `PersistenceReceipt` means the current document was committed;
new local edits make that acknowledgement stale, and failures must remain
visible as not saved. The endpoint does not promise durability for updates that
have not reached the server.

History delivery has an outbox. Failed writes are reconciled after loading,
explicit stores/flushes, startup and every 30 seconds. A completion receipt is
committed with the history entry so a lost acknowledgement does not duplicate
it. Completed outbox records discard their copied payload; deleting the board
removes its receipts. History remains a collaboration convenience rather than a
security audit of authenticated authorship. Document persistence and history
outbox staging are separate commits: a crash between them can leave a history
gap without losing the saved document. A rejected outbox insert is retried in
memory and is not durable until that insert succeeds.

## Backups
The backups run on their own (spec 35a); no cron job is needed.
- `db` hands every change of the database (each WAL segment) to [pgBackRest](https://pgbackrest.org), at least once a minute.
- `backup` takes a full backup of the database weekly and a differential one daily. It also takes a snapshot of the uploaded files with [restic](https://restic.net) every 15 minutes.
- Once a week, and once after the first full backup, `backup` checks the backups: it restores the newest backup next to the database, starts it, reads every table, compares the migrations with the live database and checks that every file the copy refers to is in the files backup. Then it verifies both repositories.
- Everything is encrypted with `BACKUP_PASSPHRASE` and kept for `BACKUP_RETENTION_DAYS` days (14). Any moment in that window can be restored.

The backups lie in the volume `covibes_backups`. That protects against mistakes and broken updates, but not against losing the server. For that, configure a bucket.

### A copy off the server
Any S3-compatible object storage works, e.g. AWS S3, Hetzner Object Storage, Backblaze B2 or Cloudflare R2. Create a bucket (Covibes does not create it) and an access key that may read, write, list and delete in it. Then fill in `deploy/.env`:

```bash
BACKUP_S3_ENDPOINT=s3.eu-central-1.amazonaws.com    # host name, optionally :port, no https://
BACKUP_S3_REGION=eu-central-1
BACKUP_S3_BUCKET=covibes-backups
BACKUP_S3_KEY=…
BACKUP_S3_SECRET=…
```

With providers that do not offer a host name per bucket, also set `BACKUP_S3_URI_STYLE=path`. `BACKUP_S3_PATH` (default `/covibes`) is the folder in the bucket. After `docker compose up -d`, every WAL segment, every backup and every snapshot also goes into the bucket, and the weekly check restores from there as well.

A bucket whose certificate is not from a public certificate authority, e.g. a MinIO of your own, needs its authority's certificate in the containers. Mount it into `db`, `backup` and `restore` with a Compose override and set `BACKUP_S3_CA_FILE` to its path in the containers. `deploy/test/compose.test.yaml` shows how.

### Checking the backups
```bash
docker compose ps backup                              # healthy or unhealthy
docker compose exec backup covibes-backup status      # the newest backups, snapshots and checks, and any problems
docker compose logs backup                            # one JSON line per event
```

`backup` turns unhealthy in these cases:
- the newest database backup in a repository is older than 26 hours
- the newest files snapshot is older than an hour
- WAL archiving fails
- the last check failed

The events are `backup_succeeded`, `backup_failed`, `snapshot_failed`, `archive_failing`, `restore_check_passed`, `restore_check_failed` and `offsite_missing`. Nothing in them is secret.

For a monitor that raises the alarm when the backups stop, set `BACKUP_HEARTBEAT_URL`, e.g. to a [healthchecks.io](https://healthchecks.io) check or an Uptime Kuma push monitor. `backup` calls it after every healthy round, i.e. every 15 minutes. Give the monitor a grace period of an hour.

By hand, in the running service:

```bash
docker compose exec backup covibes-backup backup full     # or diff
docker compose exec backup covibes-backup snapshot
docker compose exec backup covibes-backup check
docker compose exec backup covibes-backup pgbackrest info
docker compose exec backup covibes-backup restic local snapshots   # or offsite
```

### Restoring
A restore always covers the whole instance: the database and the uploaded files. Files are only added, never deleted. The database must be stopped first:

```bash
docker compose stop monitor app worker backup db
docker compose run --rm restore latest                       # the newest state
docker compose run --rm restore '2026-11-30 14:05:00+01'     # or a moment, with its time zone
docker compose up -d
```

After `up`, the database replays the archived changes up to the target and then opens. `backup` takes a new full backup into every repository. Look at `docker compose logs db` if Covibes does not come up:
- *recovery ended before configured recovery target was reached*: the moment lies after the newest archived change. Restore again with an earlier time or with `latest`.
- A moment older than `BACKUP_RETENTION_DAYS` cannot be reached.

**On a new server**, when the old one is lost (this needs the bucket):
1. Copy the repository and the old `deploy/.env`. It must have the same `BACKUP_PASSPHRASE` and `BACKUP_S3_*`. If `.env` is lost with the server, write it anew with the passphrase from its safe place.
2. Run:
   ```bash
   docker compose build
   docker compose run --rm restore latest
   docker compose up -d
   ```
   The restore reads from the bucket because the local backups are missing; `--from offsite` forces that.

Covibes is then in the state of the last archived change, at most about a minute before the loss. Files uploaded in the last 15 minutes before the loss can be missing.

### Exporting the database
For moving to another PostgreSQL, e.g. a managed database, an export with `pg_dump` remains possible. It is not a backup:

```bash
docker compose exec -T db pg_dump -U postgres -Fc covibes > covibes-$(date +%F).dump
```

### Changing the passphrase
Existing backups stay encrypted with the passphrase they were made with. If it has to change, e.g. because it leaked, start new repositories:
1. `docker compose stop backup`.
2. Move the old local backups aside:
   ```bash
   docker compose run --rm --entrypoint sh restore -c 'mkdir /backups/old && mv /backups/database /backups/files /backups/old/ && rm -rf /backups/state'
   ```
3. Set the new `BACKUP_PASSPHRASE`. With a bucket, set a new `BACKUP_S3_PATH` as well, e.g. `/covibes-2`.
4. `docker compose up -d`.

The old backups can only be read with the old passphrase. Keep it until they are older than the retention, then delete `/backups/old` and the old folder in the bucket.

## Monitoring
The `monitor` service checks the instance once a minute (spec 35b) and sends a mail to `OPERATOR_EMAIL` when an alert opens, when it gets worse, once a day while it stays open, and when it resolves. Each mail names the section of the runbook (`context/runbook.md`) that helps.

| Alert | Opens after about | When |
|---|---|---|
| `not_ready` (critical) | 3 minutes | `/ready` does not answer, or answers not ready; the mail names the failed checks |
| `ai_failing` (warning) | 5 minutes | the worker reports that model calls fail |
| `jobs_waiting` (warning) | 3 minutes | the oldest due job has waited more than 10 minutes |
| `backups_unhealthy` (critical) | 30 minutes | `backup` reports a problem, or has not reported its health for 30 minutes |
| `disk_low` (warning, critical below 5 %) | 3 minutes | less than 15 % of the space or of the inodes is free on a volume's disk |

Two kinds of mails need no alert to open:
- **Budget warning:** sent once, as soon as 80 % of the instance's monthly AI budget is committed (spec 40).
- **Errors:** at most every 15 minutes, listing API requests that ended in an error 500, jobs that failed for good and AI runs that failed for good.

No alert opens in the first ten minutes after the monitor starts, so starting or updating the deployment sends nothing.

### Settings
- `OPERATOR_EMAIL`: one address or several, separated by commas. The mails go out through `SMTP_URL` and `MAIL_FROM`, like the login mails. Without them, alerts only appear in `docker compose logs monitor`.
- `MONITOR_HEARTBEAT_URL` (recommended): called every minute while no alert is open and every alert mail was delivered. Create a check at [healthchecks.io](https://healthchecks.io) or a push monitor in Uptime Kuma with a period of 1 minute and a grace period of 10 minutes. It raises the alarm when the calls stop: the server or Docker is down, an alert is open, or the mails do not get through. It covers the backups too, so `BACKUP_HEARTBEAT_URL` is optional.

Check that alerts reach you:

```bash
docker compose exec monitor node dist/monitor.js test      # a test mail, and one heartbeat call
docker compose exec monitor node dist/monitor.js status    # open alerts, and what waits to be sent
docker compose logs monitor                                # one JSON line per alert
```

### Watching from outside
The heartbeat says that the server is alive. Whether people can reach Covibes depends on the domain, the web server and its certificate as well. Set up an HTTP check of `https://<your domain>/ready` in the same outside monitor, e.g. UptimeRobot or Uptime Kuma on another machine: every minute, expecting status 200, with a warning 14 days before the certificate expires.

### Error reports
The server stores its unexpected errors by kind and hour in the table `error_reports` and deletes them after 30 days. Only the admin role can read it:

```bash
docker compose exec db psql -U postgres -d covibes -c \
  "select last_at, count, name, message, place from error_reports order by last_at desc limit 20"
```

`docker compose logs app` shows the same errors with their full stack.

### Planned maintenance
Stop the monitor before you stop other services on purpose, e.g. `docker compose stop monitor app` before work on the server. `docker compose up -d` starts everything again. A restart of the monitor alone loses nothing: open alerts and what it has reported stay in its volume.

## Troubleshooting
- **Overview:** `docker compose ps`; logs with `docker compose logs -f app` or `docker compose logs setup`
- **`Production needs a way to sign in`:** `.env` configures neither SMTP nor GitLab; see "Sign-in".
- **`Invalid environment variables`:** the message names every missing or invalid variable.
- **`setup` fails with a password error:** `POSTGRES_PASSWORD` only takes effect on the very first start of the volume. Do not change it afterwards, or change the password inside PostgreSQL as well.
- **The canvas stays empty or keeps reconnecting:** the web server does not forward WebSockets, or the domain does not match `APP_URL` exactly.
- **The login mail does not arrive:** check the `app` log, the sender (`MAIL_FROM`) and the spam folder.
- **No alert mails arrive:** `docker compose exec monitor node dist/monitor.js test` shows whether mail and heartbeat work, and `status` shows a failing delivery under `delivery`. Check `OPERATOR_EMAIL`, `SMTP_URL`, `MAIL_FROM` and the spam folder.
- **`monitor` is unhealthy:** its rounds stopped; `docker compose logs monitor`, then `docker compose restart monitor`.
- **`backup` is unhealthy:** `docker compose exec backup covibes-backup status` lists the problems under `problems`; `docker compose logs backup` shows the events. The runbook (`context/runbook.md`) has the next steps.
- **The database log repeats `archive command failed`:** the backups cannot take WAL. On a first start this lasts only until `backup` has prepared the repositories. Otherwise check the backup volume's free space and, with a bucket, its reachability and access key. PostgreSQL keeps the WAL up to 4 GiB meanwhile, then pgBackRest drops it and the next full backup closes the gap.
- **The log warns that the client IP could not be determined:** Covibes is reached without the web server in front, e.g. directly on `127.0.0.1:3000` for a test. The sign-in rate limit then counts all visitors together. Behind the web server from "Web server in front" the warning disappears.

## Security
- `.env` holds all secrets: readable only by the operator (`chmod 600`), never committed. Keep `BACKUP_PASSPHRASE` outside the server as well.
- The backups are encrypted before they leave PostgreSQL's container or the backup service, also for the bucket.
- Database and app are only reachable on the server itself; from outside only through the web server with HTTPS.
- The monitor uses the admin role only in read-only transactions and mounts the volumes read-only. Alert mails carry the first lines of error messages, so `OPERATOR_EMAIL` should only name the people who run the instance.
- In production Covibes sets security headers and secure cookies.

## AI budget admission and uncertain attempts

Spec 40 adds an instance allowance of 20 USD per UTC calendar month, alongside the project
month and person day. Configure `AI_LIMIT_INSTANCE_MONTH_USD` in `deploy/.env`; zero explicitly
disables this limit. Every actual gateway invocation, including short classifications and
retries, reserves its configured `AI_MAX_CALL_USD` before it starts. Production AI calls remain
paused without a positive bound; local development defaults to 1 USD. Set a conservative bound
for the models and workloads you allow. A call starts only if the entire reservation fits every
enabled allowance. Lower reservations admit more concurrent calls, but must not misrepresent
the cost the provider may incur.

The Claude Agent SDK receives the same value as `maxBudgetUsd`. It limits its loop softly and
cannot enforce a strict cap on the provider's final bill. Actual reported overspend is recorded
and prevents further admissions. The instance allowance guarantees atomic admission against
reserved amounts, not a ceiling on the provider invoice. Direct APIs in spec 44 can supply
stronger token and cost bounds.

The worker emits an `ai_budget_warning` JSON log when spending plus reservations first reaches
80 percent in a month. `ai_budget_warnings` durably deduplicates the warning across workers, and
the monitor mails it to `OPERATOR_EMAIL` (see [Monitoring](#monitoring)). No prompts, secrets or
user identifiers are logged.

Caught failures and cancellations preserve the reported partial usage. An abrupt process death
can leave no durable usage report; without a final result, the unaccounted reservation remains
held in `ai_attempts`, even after a restart. A crash never silently refunds spending. Operators can inspect these rows with their admin database connection. After stopping
the relevant work and verifying its final cost in the provider records, release the hold with:

```bash
pnpm --filter @covibes/server ai:reconcile ATTEMPT_UUID 0.25 'Provider invoice verified after worker stop'
```

Run this on the operator's checkout with `DATABASE_ADMIN_URL` configured. The command records
the note and additional cost, marks the attempt reconciled, and releases its hold atomically. It
rejects a lower cost than already accounted or a second reconciliation. It must never be used
to release an invocation that can still incur charges. Existing sessions and other non-AI work
are unaffected by AI limits.
