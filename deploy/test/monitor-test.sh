#!/usr/bin/env bash
# End-to-end test of the monitor (spec 35b), run by .github/workflows/monitor.yml:
#
#   deploy/test/monitor-test.sh [--no-build]
#
# Starts the whole deployment under its own project name with a throwaway environment, a mail sink
# and a heartbeat receiver (deploy/test/compose.test.yaml), and checks that alerts, events and the
# heartbeat reach the operator. The monitor runs a round every five seconds instead of every minute.
# Everything it created is removed at the end.
set -Eeuo pipefail

HERE=$(cd -- "$(dirname -- "$0")" && pwd)
DEPLOY=$(dirname -- "$HERE")
PROJECT=covibes-monitor-test
HOST=localhost:3998
BUILD=--build
for arg in "$@"; do
  case $arg in
    --no-build) BUILD=--no-build ;;
    *)
      echo "unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

WORK=$(mktemp -d)
export BACKUP_TEST_DIR=$WORK

compose() {
  docker compose -p "$PROJECT" --env-file "$WORK/test.env" \
    -f "$DEPLOY/compose.yaml" -f "$HERE/compose.test.yaml" "$@"
}

cleanup() {
  local code=$?
  if ((code != 0)); then
    echo '--- logs of the failed run ---'
    compose logs --no-color --tail 80 monitor mail heartbeat app worker backup 2>&1 || true
  fi
  compose --profile restore down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

step() { printf '\n== %s\n' "$*"; }
fail() {
  printf 'FAILED: %s\n' "$*" >&2
  exit 1
}

wait_for() {
  local what=$1 seconds=$2 waited=0
  shift 2
  until "$@" >/dev/null 2>&1; do
    ((waited < seconds)) || fail "timed out waiting for $what"
    sleep 3
    waited=$((waited + 3))
  done
}

sql() { compose exec -T db psql -U postgres -d covibes -AtqX -v ON_ERROR_STOP=1 -c "$1"; }

monitor() { compose exec -T monitor node dist/monitor.js "$@"; }

# The mail sink prints each mail as one line; these count the mails that contain all given texts.
mails() {
  local lines text
  lines=$(compose logs --no-color mail 2>/dev/null | grep '^[^|]*| mail ' || true)
  for text in "$@"; do lines=$(grep -F -- "$text" <<<"$lines" || true); done
  if [[ -z $lines ]]; then echo 0; else wc -l <<<"$lines"; fi
}

mailed() { (($(mails "$@") > 0)); }

beats() { compose logs --no-color heartbeat 2>/dev/null | grep -c 'heartbeat /monitor' || true; }

more_beats_than() { (($(beats) > $1)); }

no_alert_open() { test "$(monitor status | jq '.alerts | length')" = 0; }

delivery_failing() { monitor status | jq -e '.delivery.failingSince' >/dev/null; }

job_failed() {
  test "$(sql "select count(*) from graphile_worker.jobs
    where task_identifier = '$1' and attempts >= max_attempts and last_error is not null")" -gt 0
}

error_stored() { test "$(sql 'select count(*) from error_reports')" -gt 0; }

archived() { test "$(sql "select coalesce(last_archived_wal >= '$1', false) from pg_stat_archiver")" = t; }

archive_now() {
  local wal
  wal=$(sql 'select pg_walfile_name(pg_switch_wal())')
  wait_for "WAL segment $wal to be archived" 120 archived "$wal"
}

# Makes the server answer a request with a 500: the share view may not call its function for a
# moment, so its query fails as a bug or a broken migration would.
server_error() {
  local status
  sql 'revoke execute on function private.shared_project_id() from covibes_app'
  status=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:3998/api/share/view" \
    -H 'content-type: application/json' -H "origin: http://$HOST" \
    -d "{\"token\":\"$(printf 'x%.0s' {1..43})\"}")
  sql 'grant execute on function private.shared_project_id() to covibes_app'
  [[ $status == 500 ]] || fail "expected the share view to answer 500, got $status"
}

cat >"$WORK/test.env" <<EOF
APP_URL=http://$HOST
COVIBES_PORT=3998
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
INTERNAL_TOKEN=$(openssl rand -hex 32)
ANTHROPIC_API_KEY=sk-test-not-used
POSTGRES_PASSWORD=$(openssl rand -hex 16)
COVIBES_ADMIN_PASSWORD=$(openssl rand -hex 16)
COVIBES_APP_PASSWORD=$(openssl rand -hex 16)
SMTP_URL=smtp://mail:2525
MAIL_FROM=Covibes <monitor@example.org>
BACKUP_PASSPHRASE=$(openssl rand -hex 32)
OPERATOR_EMAIL=ops@example.org
MONITOR_HEARTBEAT_URL=http://heartbeat:8080/monitor
EOF
# compose.test.yaml mounts the certificate of the backup test's bucket; this test has no bucket.
mkdir -p "$WORK/certs"
: >"$WORK/certs/ca.crt"

step 'Start the deployment; the monitor starts once the first backups are done'
# With rounds of five seconds, the first full backup would look twelve times longer to the monitor
# than in production, so it starts after the backup service turned healthy.
compose up -d "$BUILD" --wait --wait-timeout 900 db setup app worker backup heartbeat mail
compose up -d --no-build --wait --wait-timeout 300 monitor

step 'A healthy instance opens no alert and calls the heartbeat'
wait_for 'the first heartbeat of the monitor' 120 more_beats_than 0
no_alert_open || fail "alerts are open on a healthy instance: $(monitor status)"

step 'The test alert reaches the operator'
output=$(monitor test) || fail "the test alert failed: $output"
grep -q '^mail: sent to ops@example.org$' <<<"$output" || fail "no test mail: $output"
grep -q '^heartbeat: called$' <<<"$output" || fail "no heartbeat: $output"
wait_for 'the test mail' 30 mailed "Subject: [$HOST] Test: alerts reach you" 'To: ops@example.org'

step 'A stopped worker opens "not ready", and the heartbeat stops until it is back'
compose stop worker
wait_for 'the alert mail' 180 mailed "Subject: [$HOST] Critical: The instance is not ready" \
  'worker: the worker has not reported for more than 45 seconds' 'The instance is not ready'
before=$(beats)
sleep 15
[[ $(beats) == "$before" ]] || fail 'the heartbeat was called while an alert is open'
compose start worker
wait_for 'the resolution mail' 120 mailed "Subject: [$HOST] Resolved: The instance is not ready"
wait_for 'the heartbeat to come back' 60 more_beats_than "$before"

step 'A budget warning reaches the operator'
sql "insert into ai_budget_warnings (month, committed_usd, limit_usd)
  values (date_trunc('month', now())::date, 16.2, 20)"
month=$(date -u +%Y-%m)
wait_for 'the budget mail' 120 mailed "Subject: [$HOST] Warning: 80 % of the AI budget for $month" \
  '16.20 of 20.00 USD'

step 'While the monitor is stopped, a job fails for good and the server answers a 500: one mail names both'
# Stopped, so both fall into the first round after the restart; the restart loses neither.
compose stop monitor
sql "select graphile_worker.add_job('away_summary', '{}'::json, max_attempts => 1)" >/dev/null
server_error
wait_for 'the job to fail for good' 60 job_failed away_summary
wait_for 'the server to store its error report' 60 error_stored
sleep 65
compose start monitor
wait_for 'the error mail' 120 mailed "Subject: [$HOST] Errors:" 'away_summary' 'POST /api/share/view' \
  'permission denied for function shared_project_id'
(($(mails "Subject: [$HOST] Errors:") == 1)) || fail 'the errors were not collected into one mail'

step 'Mails that cannot be delivered stop the heartbeat until they are'
compose stop mail
last_month=$(date -u -d "$(date -u +%Y-%m-15) -1 month" +%Y-%m)
sql "insert into ai_budget_warnings (month, committed_usd, limit_usd) values ('$last_month-01', 17, 20)"
wait_for 'the delivery to fail' 120 delivery_failing
before=$(beats)
sleep 15
[[ $(beats) == "$before" ]] || fail 'the heartbeat was called while mails could not be delivered'
compose start mail
wait_for 'the delayed mail' 120 mailed "Subject: [$HOST] Warning: 80 % of the AI budget for $last_month"
wait_for 'the heartbeat to come back' 60 more_beats_than "$before"

step 'A failed restore check of the backups opens "backups unhealthy"'
sql 'create table public.monitor_test_files (storage_key text)'
sql "insert into public.monitor_test_files values ('$(cat /proc/sys/kernel/random/uuid)')"
archive_now
if compose exec -T backup covibes-backup check >/dev/null 2>&1; then
  fail 'the restore check passed although a referenced file is missing'
fi
wait_for 'the backup alert' 400 mailed "Subject: [$HOST] Critical: The backups are unhealthy" \
  'the last restore check failed'
sql 'drop table public.monitor_test_files'
archive_now
compose exec -T backup covibes-backup check >/dev/null || fail 'the restore check did not pass again'
wait_for 'the backup resolution' 120 mailed "Subject: [$HOST] Resolved: The backups are unhealthy"

step 'All monitor tests passed'
