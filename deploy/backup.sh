#!/usr/bin/env bash
# Backs up the database of CabriCode Cloud and deletes old backups.
#   ./backup.sh              writes a new backup
#   ./backup.sh test [file]  loads a backup, by default the newest, into a scratch database, and removes that again
# BACKUP_DIR (default ~/cabricode-backups) and KEEP_DAYS (default 14) can be set.
# deploy/.env is not in it. Without its BETTER_AUTH_SECRET a backup is of little use.
# Guide: docs/user/self-hosting.md
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-${HOME}/cabricode-backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
SCRATCH_DB=cabricode_restore_test
cd "$(dirname "${BASH_SOURCE[0]}")"

postgres() { docker compose exec -T postgres "$@"; }

umask 077
mkdir -p "${BACKUP_DIR}"
case "${1:-backup}" in
  backup)
    file="${BACKUP_DIR}/cabricode-$(date +%Y-%m-%d-%H%M%S).dump"
    trap 'rm -f "${file}.part"' EXIT
    postgres pg_dump -U cabricode -Fc cabricode >"${file}.part"
    # Fails on a file that pg_restore can't read.
    postgres pg_restore --list <"${file}.part" >/dev/null
    mv "${file}.part" "${file}"
    # Only after a good backup, so that a broken server doesn't use up the old ones.
    find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'cabricode-*.dump' -mtime "+${KEEP_DAYS}" -delete
    echo "Saved ${file}"
    ;;
  test)
    file="${2:-$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'cabricode-*.dump' | sort | tail -n 1)}"
    [[ -n "${file}" ]] || { echo "There is no backup in ${BACKUP_DIR}." >&2; exit 1; }
    # Without the notice that there is nothing to drop.
    drop() { postgres env PGOPTIONS=--client-min-messages=warning dropdb -U cabricode --if-exists "${SCRATCH_DB}"; }
    drop
    trap drop EXIT
    postgres createdb -U cabricode "${SCRATCH_DB}"
    postgres pg_restore -U cabricode -d "${SCRATCH_DB}" --exit-on-error <"${file}"
    users="$(postgres psql -U cabricode -d "${SCRATCH_DB}" -Atc 'select count(*) from "user"')"
    echo "${file} can be restored. It has ${users} accounts."
    ;;
  *)
    echo "Use: $0 [test [file]]" >&2
    exit 1
    ;;
esac
