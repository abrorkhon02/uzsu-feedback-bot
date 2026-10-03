#!/usr/bin/env bash
# Daily pg_dump of the feedback bot database to a dated gzip file, with
# simple age-based rotation. Intended for the feedbackbot user's crontab
# (see docs/DEPLOY.md). Connection settings come from the usual libpq
# variables (PGHOST, PGPORT, PGUSER, PGPASSWORD) or peer authentication.
#
# Environment:
#   DB_NAME      database to dump            (default: uzsu_feedback)
#   BACKUP_DIR   directory for the dumps     (default: $HOME/backups)
#   KEEP_DAYS    delete dumps older than N   (default: 14)
set -euo pipefail

DB_NAME="${DB_NAME:-uzsu_feedback}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

if ! [[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || [ "$KEEP_DAYS" -lt 1 ]; then
  echo "KEEP_DAYS must be a positive integer" >&2
  exit 1
fi

# Dumps contain named submitters' identities: readable by the owner only.
umask 077
mkdir -p "$BACKUP_DIR"

stamp="$(date +%F)"
target="$BACKUP_DIR/${DB_NAME}-${stamp}.sql.gz"
partial="$target.partial"

# Write to a temporary name first so a failed dump never replaces a good one.
trap 'rm -f "$partial"' EXIT
pg_dump --no-owner --no-privileges --dbname="$DB_NAME" | gzip -9 > "$partial"
gzip -t "$partial"
mv "$partial" "$target"
trap - EXIT

find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}-*.sql.gz" -mtime +"$KEEP_DAYS" -delete

echo "backup written: $(basename "$target")"
