#!/usr/bin/env bash
# End-to-end test of the backups (spec 35a), run by .github/workflows/backup.yml:
#
#   deploy/test/backup-test.sh [--no-build] [--no-offsite]
#
# Starts the whole deployment under its own project name with a throwaway environment, restores to a
# point in time, breaks and repairs the restore check, follows the heartbeat and, with the local S3
# server, loses every volume and restores the latest state from the bucket alone. Everything it
# created is removed at the end.
set -Eeuo pipefail

HERE=$(cd -- "$(dirname -- "$0")" && pwd)
DEPLOY=$(dirname -- "$HERE")
PROJECT=covibes-backup-test
BUILD=--build
OFFSITE=1
for arg in "$@"; do
  case $arg in
    --no-build) BUILD=--no-build ;;
    --no-offsite) OFFSITE=0 ;;
    *)
      echo "unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

WORK=$(mktemp -d)
export BACKUP_TEST_DIR=$WORK
profiles=()
if ((OFFSITE)); then profiles=(--profile offsite); fi

compose() {
  docker compose -p "$PROJECT" --env-file "$WORK/test.env" \
    -f "$DEPLOY/compose.yaml" -f "$HERE/compose.test.yaml" "${profiles[@]}" "$@"
}

cleanup() {
  local code=$?
  if ((code != 0)); then
    echo '--- logs of the failed run ---'
    compose logs --no-color --tail 60 db backup setup app 2>&1 || true
  fi
  compose --profile restore --profile offsite down -v --remove-orphans >/dev/null 2>&1 || true
  # The S3 server's files belong to root inside its container.
  docker run --rm -v "$WORK:/work" covibes-postgres:latest rm -rf /work/s3 >/dev/null 2>&1 || true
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

backup() { compose exec -T backup covibes-backup "$@"; }

uuid() { cat /proc/sys/kernel/random/uuid; }

archived() { test "$(sql "select coalesce(last_archived_wal >= '$1', false) from pg_stat_archiver")" = t; }

archived_wal() { sql "select coalesce(last_archived_wal, '') from pg_stat_archiver"; }

archive_moved_from() { [[ $(archived_wal) != "$1" ]]; }

# Switches to a new WAL segment and waits until it is archived, so a restore can reach what was
# written before.
archive_now() {
  local wal
  wal=$(sql 'select pg_walfile_name(pg_switch_wal())')
  wait_for "WAL segment $wal to be archived" 120 archived "$wal"
}

check_passed() { test "$(backup status | jq -r '.check.result')" = passed; }

full_backups_done() { backup status | jq -e '[.fullRequested[]?] | all(. == false)'; }

heartbeats() { compose logs --no-color heartbeat 2>/dev/null | grep -c 'heartbeat /ping' || true; }

more_heartbeats_than() { (($(heartbeats) > $1)); }

cat >"$WORK/test.env" <<EOF
APP_URL=http://localhost:3999
COVIBES_PORT=3999
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
INTERNAL_TOKEN=$(openssl rand -hex 32)
ANTHROPIC_API_KEY=sk-test-not-used
POSTGRES_PASSWORD=$(openssl rand -hex 16)
COVIBES_ADMIN_PASSWORD=$(openssl rand -hex 16)
COVIBES_APP_PASSWORD=$(openssl rand -hex 16)
SMTP_URL=smtp://mail.invalid:25
MAIL_FROM=Covibes <no-reply@example.org>
BACKUP_PASSPHRASE=$(openssl rand -hex 32)
BACKUP_HEARTBEAT_URL=http://heartbeat:8080/ping
EOF

# A throwaway authority and a certificate for the S3 server, whose name in the network is `s3`.
mkdir -p "$WORK/certs" "$WORK/s3/data/covibes-test" "$WORK/s3/meta"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Covibes backup test CA' \
  -keyout "$WORK/certs/ca.key" -out "$WORK/certs/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj '/CN=s3' -keyout "$WORK/certs/s3.key" \
  -out "$WORK/certs/s3.csr" 2>/dev/null
openssl x509 -req -in "$WORK/certs/s3.csr" -CA "$WORK/certs/ca.crt" -CAkey "$WORK/certs/ca.key" \
  -CAcreateserial -days 1 -extfile <(printf 'subjectAltName=DNS:s3') -out "$WORK/certs/s3.crt" 2>/dev/null
chmod 644 "$WORK/certs/"*
if ((OFFSITE)); then
  cat >>"$WORK/test.env" <<EOF
BACKUP_S3_ENDPOINT=s3:7070
BACKUP_S3_REGION=us-east-1
BACKUP_S3_BUCKET=covibes-test
BACKUP_S3_KEY=$(openssl rand -hex 10)
BACKUP_S3_SECRET=$(openssl rand -hex 20)
BACKUP_S3_URI_STYLE=path
BACKUP_S3_CA_FILE=/run/backup-test/ca.crt
EOF
fi

step 'The deployment does not start without BACKUP_PASSPHRASE'
if output=$(docker compose -p "$PROJECT" --env-file <(grep -v '^BACKUP_PASSPHRASE=' "$WORK/test.env") \
  -f "$DEPLOY/compose.yaml" config 2>&1); then
  fail 'compose accepted the deployment without BACKUP_PASSPHRASE'
fi
grep -q 'BACKUP_PASSPHRASE' <<<"$output" || fail "the message does not name BACKUP_PASSPHRASE: $output"

step 'Start the deployment; the first backups and the first restore check run on their own'
compose up -d "$BUILD" --wait --wait-timeout 900
wait_for 'the first restore check' 600 check_passed
backup status | jq -c '{backups, snapshots, check: .check.result, offsite, problems}'

step 'A change reaches the archive within about a minute without any help'
last=$(archived_wal)
sql 'create table public.backup_test_rows (id int primary key, phase text not null)'
wait_for 'the change to be archived on its own' 120 archive_moved_from "$last"

step 'Write rows and a file before a point in time, then change both after it'
sql "insert into public.backup_test_rows select g, 'before' from generate_series(1, 100) g"
key=$(uuid)
compose exec -T app sh -c "printf 'kept by the backup\n' > /data/files/$key"
backup snapshot
sleep 2
target=$(sql "select to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') || '+00'")
sleep 2
sql "insert into public.backup_test_rows select g, 'after' from generate_series(101, 200) g"
compose exec -T app rm "/data/files/$key"
backup snapshot
archive_now

step "Restore to $target"
compose stop app worker backup db
compose run --rm restore "$target"
compose up -d --wait --wait-timeout 600
counts=$(sql "select count(*) filter (where phase = 'before') || ' ' || count(*) filter (where phase = 'after')
  from public.backup_test_rows")
[[ $counts == '100 0' ]] || fail "expected 100 rows before and 0 after the point in time, found $counts"
compose exec -T app test -f "/data/files/$key" || fail 'the file deleted after the point in time is not back'
echo 'Rows and file are as they were at the point in time.'

step 'The restore check passes after the restore, and the heartbeat follows the health'
wait_for 'the full backup after the restore' 300 full_backups_done
backup check
before=$(heartbeats)
backup round
wait_for 'a heartbeat after a healthy round' 30 more_heartbeats_than "$before"

step 'A file the database refers to that is not in the backup fails the check'
sql 'create table public.backup_test_files (storage_key text)'
sql "insert into public.backup_test_files values ('$(uuid)')"
archive_now
if output=$(backup check); then fail 'the restore check passed although a referenced file is missing'; fi
grep -q '"event":"restore_check_failed"' <<<"$output" || fail "no restore_check_failed event: $output"
if backup health; then fail 'the backup service stayed healthy after a failed check'; fi
before=$(heartbeats)
backup round || true
sleep 3
[[ $(heartbeats) == "$before" ]] || fail 'the heartbeat was called while the service is unhealthy'
sql 'delete from public.backup_test_files'
archive_now
backup check || fail 'the restore check did not pass again'
backup health || fail 'the backup service did not turn healthy again'

if ((OFFSITE)); then
  step 'Lose every volume, then restore the latest state from the bucket alone'
  sql "insert into public.backup_test_rows values (1000, 'latest')"
  archive_now
  backup snapshot
  compose stop app worker backup db
  compose rm -f -s app worker backup db setup >/dev/null
  for volume in db-data files-data backups pg-run; do docker volume rm "${PROJECT}_$volume" >/dev/null; done
  compose run --rm restore latest
  compose up -d --wait --wait-timeout 900
  counts=$(sql "select count(*) filter (where phase = 'before') || ' ' || count(*) filter (where phase = 'latest')
    from public.backup_test_rows")
  [[ $counts == '100 1' ]] || fail "expected the latest state from the bucket, found $counts"
  compose exec -T app test -f "/data/files/$key" || fail 'the file is not back from the bucket'
  wait_for 'new backups in both repositories' 600 check_passed
  backup health || fail 'the backup service is not healthy after the restore from the bucket'
  echo 'Database and files came back from the bucket alone.'
fi

step 'All backup tests passed'
