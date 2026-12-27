#!/usr/bin/env bash
# Usage: scripts/backup.sh <dest-dir>
# Writes a private (0700) backup directory <dest-dir>/hidoki-<timestamp>-<id>/ holding hidoki.db and
# files/, and prints its path. The database is copied with SQLite's online backup, so the server
# keeps running; only attachments referenced by that snapshot are copied, and each is checked
# against its recorded size and SHA-256. The backup is published only after it validates.
# Docker mode (default): backs up the running compose service; no host Node needed.
# Host mode: set HIDOKI_DATA_DIR to back up a data directory directly (needs Node 24+).
set -euo pipefail
umask 077

[ $# -eq 1 ] || { echo "usage: backup.sh <dest-dir>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P)
. "$here/legacy.sh"
mkdir -p "$1"
dest_root=$(cd "$1" && pwd -P)
part=$(mktemp -d "$dest_root/.partial.XXXXXX")
remote=""
cleanup() {
  rm -rf "$part"
  [ -z "$remote" ] || (cd "$here/.." && docker compose exec -T hidoki rm -rf "$remote") >/dev/null 2>&1 || true
}
trap cleanup EXIT
data_dir=${HIDOKI_DATA_DIR:-$LEGACY_DATA_DIR}

if [ -n "$data_dir" ]; then
  [ -d "$data_dir" ] || { echo "$data_dir is not a directory" >&2; exit 1; }
  node "$here/hidoki-backup.mjs" snapshot "$data_dir" "$part/b" >&2
else
  cd "$here/.."
  remote=$(docker compose exec -T hidoki mktemp -d /data/.backup.XXXXXX)
  docker compose exec -T hidoki node scripts/hidoki-backup.mjs snapshot /data "$remote/b" >&2
  mkdir "$part/b"
  docker compose exec -T hidoki tar -C "$remote/b" -c . | tar -x --no-same-owner -C "$part/b"
  chmod -R u+rwX,go-rwx "$part/b"
  owner=$(ls -nd "$part/b" | awk '{print $3":"$4}')
  docker compose run --rm -T --no-deps --user "$owner" -v "$part/b":/backup:ro --entrypoint node hidoki \
    scripts/hidoki-backup.mjs verify /backup >&2
fi

final="$dest_root/hidoki-$(date +%Y%m%d-%H%M%S)-${part##*.}"
[ ! -e "$final" ] || { echo "$final already exists" >&2; exit 1; }
mv "$part/b" "$final"
echo "$final"
