# 35b Monitoring and Alerts for the Operator

> **Worked out on 2026-11-30.** Second part of the launch preparation (spec 35). The coding agent builds it next to the open M8 pull requests (owner's go-ahead, 2026-11-30). Spec 35a made the data recoverable and reports the state of the backups. This part makes sure the operator hears of every other problem of a running instance before the users report it.

## Goal
- The operator gets a mail when one of these happens:
  - the instance stops answering or is not ready
  - AI calls fail
  - jobs wait too long or fail for good
  - the AI budget nears its monthly limit
  - the backups are unhealthy
  - the disk fills up
  - the server hits an unexpected error
- A heartbeat lets a monitor outside the server raise the alarm when the server, Docker, the mail delivery or the monitoring itself is gone. A check of `/ready` from outside covers the way in: DNS, the web server and its certificate.
- An alert says what is wrong, since when, and which section of the runbook (`context/runbook.md`) helps. It is sent when it opens, when it gets worse, once a day while it stays open, and when it resolves.
- The monitoring runs inside the Compose deployment without a manual step. It needs no service of a particular provider (invariant 10).

## Roles
| Who | Does what |
|---|---|
| **Owner** | chooses the outside monitor for the heartbeat and the uptime check (with the hosting, spec 35e) and who receives the alerts |
| **Operator** | sets `OPERATOR_EMAIL` and optionally `MONITOR_HEARTBEAT_URL`, sets up the outside checks, answers alerts with the runbook |
| **Coding agent** | monitor service, error reports of the server, the backup service's health file, the test in CI, guide and runbook |

## Design decisions
- **A `monitor` service from the app image.** A small Node process (`dist/monitor.js`) checks the instance once a minute; each pass is called a round. It runs next to the app, not inside it, so it still reports when the app, the worker or the database are down. It has no port.
  - It reads the app's `/ready` (spec 41) over the internal network. It reads the database with the admin role, like the worker, but only in read-only transactions.
  - It reads the backup service's health from the backup volume (read-only) and the free space of the volumes.
  - It keeps its state in its own volume `monitor-data`: open alerts, what was reported, what is still to be sent. A restart or an update therefore neither sends an alert twice nor loses an event.
  - Considered and not chosen:
    - Prometheus with Alertmanager and Grafana: the standard for larger setups. For one small instance it means three more services with their own configuration, and the alerts would still need their own rules.
    - A hosted error or uptime service: quick to start, but the owner would first have to decide on the provider's data processing agreement and the privacy notice (35d, 35e), and the errors would leave the server.
    - Checks inside the worker: one process less, but nobody reports when the worker or the database is down.
- **Alerts by mail, through the instance's own SMTP.**
  - `OPERATOR_EMAIL` receives the alerts: one address, or several separated by commas. They are sent with `SMTP_URL` and `MAIL_FROM`, like the login mails.
  - Without these settings the alerts only appear in the log, and the monitor says so when it starts.
  - The texts are English, like the guide and the log.
  - The subject starts with the instance's host from `APP_URL`, so mails from `staging` and `production` (35c) can be told apart.
- **A heartbeat for everything a mail cannot report.**
  - An optional `MONITOR_HEARTBEAT_URL` is called after every round in which no alert is open and every alert mail was delivered.
  - A monitor that waits for these calls raises the alarm when they stop: the server or Docker is down, the monitor hangs, or the mail does not get through. Examples are healthchecks.io and the push monitor of Uptime Kuma.
  - The heartbeat covers the backups as well. The backup heartbeat of 35a stays optional.
- **An uptime check from outside.** The guide describes an HTTP check of `https://<domain>/ready` every minute by the outside monitor, with a warning before the certificate expires. It is set up there, not in the instance.
- **Conditions and events.**
  - A condition is a state that lasts, e.g. "not ready". An alert for it opens only after it held for several rounds in a row, and resolves only after it passed for several rounds, so a short hiccup sends nothing (table below).
  - No condition opens in the first ten rounds after the monitor starts, so starting or updating the deployment sends nothing.
  - An event happens once, e.g. a budget warning. Each round reads the events up to one minute before the round. This way a row whose transaction commits a few seconds after its timestamp is not missed.
- **What is checked:**

  | Alert | Severity | Opens after | Resolves after | Holds when |
  |---|---|---|---|---|
  | `not_ready` | critical | 3 rounds | 2 rounds | `/ready` does not answer within 5 seconds, or answers `not_ready`. The alert names the failed checks: database, migrations, worker, collaboration. |
  | `ai_failing` | warning | 5 rounds | 1 round | the worker reports that model calls fail and that it waits before the next try (spec 41) |
  | `jobs_waiting` | warning | 3 rounds | 2 rounds | the instance is ready, but the oldest job that is due has waited for more than 10 minutes |
  | `backups_unhealthy` | critical | 30 rounds | 1 round | the backup service reports a problem (spec 35a), or its last report is missing or older than 30 minutes |
  | `disk_low` | warning, or critical below 5 % | 3 rounds | 30 rounds | less than 15 % of the space or of the inodes is free on the disk of a volume |

  Events:
  - A new budget warning of spec 40 (80 % of the instance's monthly limit is committed) is mailed at once.
  - Jobs that failed for good, AI runs that failed for good and the server's error reports are collected into one mail, sent at most every 15 minutes.
- **Errors of the server and of the worker reach the operator.**
  - The server collects its unexpected errors by kind. Unexpected means an API request that ends in a 500. The kind is made of the error's name, its message with numbers and ids masked, and the route.
  - Every 15 seconds the server adds the collected errors to the table `error_reports`. Each row is one kind per hour, with a count, the first message and the top of the stack. A flood of errors therefore writes a few rows, not one per request. If more than 100 kinds pile up between two writes, the rest are dropped, and the log says how many.
  - Only the admin role can read the table, as with the budget warnings; the application role has no access. Rows older than 30 days are deleted.
  - The worker needs no change. Jobs that failed for good stay in Graphile Worker's table, and AI runs that failed for good keep their reason in `ai_runs`.
  - Errors in the browser belong to the web app and follow as spec 57.
- **The backup service writes its health to a file.**
  - Two places write `/backups/state/health.json` with the time and the problems: `covibes-backup health`, which is the service's Docker health check, and the end of every round.
  - The top folder of the backup volume becomes readable for other users, so the monitor can read the file. The repositories inside stay private to the backup service, and they are encrypted.
- **Free space is measured where the data lies.** The monitor mounts the database, file and backup volumes read-only and asks for their file system's free space (`statfs`). Volumes on the same disk are reported once.
- **Commands for the operator,** run with `docker compose exec monitor node dist/monitor.js …`:
  - `status` lists the open alerts and what is still waiting to be sent.
  - `test` sends a test alert and calls the heartbeat, which checks that alerts reach the operator.
  - `health` is the service's Docker health check: it passes when the last round finished in time.
- **Planned maintenance.** Where the guide stops the database, e.g. for a restore, it stops the monitor first. `docker compose up -d` starts it again.
- **Existing instances.** The update adds the `monitor` service, the volume `monitor-data` and the table `error_reports`. No new setting is required, but the guide asks for `OPERATOR_EMAIL` in production.

## Implementation
### Monitor (`apps/server/src/monitor.ts`, `apps/server/src/monitoring/`)
- `monitor-env.ts`: the settings, checked with Zod:
  - `APP_URL`, `DATABASE_ADMIN_URL`
  - `MONITOR_READY_URL` (default `http://app:3000/ready`)
  - `OPERATOR_EMAIL`, `SMTP_URL`, `MAIL_FROM`
  - `MONITOR_HEARTBEAT_URL`
  - `MONITOR_STATE_DIR`
  - `MONITOR_INTERVAL_SECONDS` (default 60; the test shortens it)
- `checks.ts`: each condition above as an observation. It holds, passes, or is unknown when it cannot be read, e.g. the AI state while the database does not answer. An unknown observation changes nothing.
- `events.ts`: reads the events of a time window from the database.
- `alerts.ts`: a pure function of the state, the observations and the time. It opens, worsens, reminds and resolves alerts, and collects the error mail.
- `notifications.ts`: the mails and the heartbeat. A mail that fails stays pending and is tried again in the next round.
- `state.ts`: the state file, written atomically.
- `monitor.ts`: the commands `run`, `status`, `health` and `test`. The build adds it as an entry next to `index`, `setup` and `worker`.
- The log gets one JSON line for every alert that opens, worsens, is reminded or resolves, every failed delivery and every failed heartbeat.

### Error reports (`apps/server/src/monitoring/error-reports.ts`, migration `0053_error_reports.sql`)
- The collector:
  - `report(error, place)` collects an error.
  - A timer flushes the collected errors, as an upsert per kind and hour.
  - Once an hour it deletes rows older than 30 days.
- `app.ts`: the error handler reports every error it answers with a 500. `index.ts` creates the collector with the admin connection and flushes it when the server stops.
- The migration creates `error_reports` with RLS, without policies and without grants for `covibes_app`.

### Backups (`deploy/postgres/`)
- `covibes-backup`: writes `health.json` in `health` and after every round. When the schedule starts, it makes `/backups` readable for other users.
- `Dockerfile`: creates `/backups` with mode 755.

### Compose and image
- `monitor` in `deploy/compose.yaml`:
  - the app image with `node dist/monitor.js run`, restarted unless stopped
  - the settings above
  - the volume `monitor-data`, and `db-data`, `files-data` and `backups` read-only
  - the health check
  - no `depends_on`, so it starts and reports even when everything else fails
- `Dockerfile`: the state folder `/var/lib/covibes-monitor`, owned by the app's user.
- `deploy/.env.example`: `OPERATOR_EMAIL` and `MONITOR_HEARTBEAT_URL`, each explained.

### Test (`deploy/test/` and `.github/workflows/monitor.yml`)
- `monitor-test.sh` runs the deployment with the test settings of 35a and a shortened interval. `compose.test.yaml` adds a mail sink next to the heartbeat receiver. The script:
  1. waits for the monitor's heartbeat while no alert is open
  2. sends a test alert and finds it in the sink
  3. stops the worker: a mail says the instance is not ready because of the worker, and the heartbeat stops. Then starts it again: a mail says the alert resolved, and the heartbeat returns.
  4. writes a budget warning: its mail arrives
  5. lets a job fail for good and makes the server answer a request with a 500: one error mail names both
  6. stops the mail sink and causes an error: the heartbeat stops until the sink is back and the mail is delivered
  7. makes the restore check of the backups fail: the backup alert arrives
- Unit tests cover the checks (including low disk space, with a fake file system), the alerts, the texts and the collector. Database tests cover the events and the access to `error_reports`.
- The workflow runs the script on pull requests and pushes that touch `deploy/`, the `Dockerfile`, the server's monitoring or the workflow itself, and also weekly and by hand. ShellCheck checks the new script.

### Documentation
- `deploy/README.md`:
  - a section "Monitoring": what is watched, the settings, the test alert, the heartbeat, the uptime check from outside, planned maintenance
  - the restore sequences stop the monitor too
- `context/runbook.md`:
  - a table that leads from every alert to its section
  - sections for: not ready, AI calls failing, jobs waiting or failed, the AI budget, reported errors, alerts not arriving, the heartbeat stopping
  - the routine with the monitor
- `architecture.md`: the monitor in "Environments and deployment" and in the stack's "Monitoring" row.

## Out of scope
- errors in the browser (spec 57)
- metrics over time, dashboards, and collecting logs in one place
- alerts in chat services; the outside monitor offers them for the heartbeat
- choosing the outside monitor (35e)
- `staging` (35c)

## Dependencies
- Specs 02b, 22b (SMTP), 35a (backup health), 40 (budget warnings), 41 (readiness, worker heartbeat)
- No new package: `nodemailer`, `pg`, `kysely` and `zod` are already there, and the free space comes from Node's `fs.statfs`.
- In the test only: a mail sink and the heartbeat receiver, each a few lines of Node in `compose.test.yaml`

## Checklist
- [ ] The images build. `docker compose up -d --build` starts the monitor with the rest; it turns healthy, calls the heartbeat and opens no alert on a healthy instance.
- [ ] The test alert reaches `OPERATOR_EMAIL` and calls the heartbeat.
- [ ] A stopped worker opens `not_ready` by mail and stops the heartbeat. Starting the worker again resolves the alert by mail, and the heartbeat returns.
- [ ] A budget warning, a job that failed for good and a server error reach the operator by mail.
- [ ] A failing mail delivery stops the heartbeat. The mail is delivered once the way works again.
- [ ] A failed restore check of the backups opens `backups_unhealthy`.
- [ ] Low disk space opens `disk_low`, critical below 5 % (unit test).
- [ ] Unexpected server errors are stored by kind and hour, the application role cannot read them, and they are deleted after 30 days.
- [ ] The guide and the runbook cover every alert.
- [ ] The monitor workflow passes in CI. ShellCheck, `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm test`, `pnpm db:types:check` and `pnpm build` pass, and `progress-tracker.md` is updated.
