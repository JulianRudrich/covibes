# syntax=docker/dockerfile:1
# PostgreSQL 18 with the backups of spec 35a: pgBackRest archives every WAL segment and takes the
# base backups, restic keeps snapshots of the uploaded files. Used by the services `db`, `backup` and
# `restore` in deploy/compose.yaml; deploy/README.md describes them.

FROM postgres:18

# pgBackRest comes from the PostgreSQL project's apt repository, which the base image already uses;
# restic, curl and jq come from Debian.
RUN apt-get update \
  && apt-get install -y --no-install-recommends pgbackrest restic curl jq \
  && rm -rf /var/lib/apt/lists/*

# Every setting comes from the environment (covibes-backup maps it), so the packaged example
# configuration must not add anything. The monitor (spec 35b) reads the backup service's health
# below /backups; the repositories inside keep their own private modes.
RUN printf '# Settings come from the environment, see covibes-backup.\n' > /etc/pgbackrest.conf \
  && install -d -o postgres -g postgres -m 755 /backups \
  && install -d -o postgres -g postgres -m 750 /var/spool/pgbackrest

COPY --chmod=755 covibes-backup /usr/local/bin/covibes-backup
