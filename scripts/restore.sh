#!/usr/bin/env bash
# Usage: scripts/restore.sh <backup-dir>
# Replaces the instance's data with a backup made by backup.sh. Only one restore runs at a time
# (the lock is .restore.lock in the data directory). The backup is validated, then staged next to
# the live data under a name unique to this run and validated again; the previous data is moved
# to .previous-<run id> inside the data directory, not deleted. Each move is journalled before it
# happens, and if the restored instance doesn't come up healthy, the journalled moves are
# reconciled against the disk and undone; if that can't be done cleanly, the lock stays.
# Docker mode (default): the compose service, volume /data. No host Node needed. The one-shot
# containers keep the service's hardening: they read the backup as its owner and write /data as
# the image's node user, with no root and no added capabilities.
# Host mode: set HIDOKI_DATA_DIR (stop the server first).
# A backup made before the rename holds the old database file (LEGACY_DB in legacy.sh); it's restored
# as hidoki.db, and a live database under the old name is moved aside with the rest of the previous data.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: restore.sh <backup-dir>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P)
. "$here/legacy.sh"
[ -f "$1/hidoki.db" ] || [ -f "$1/$LEGACY_DB" ] || { echo "$1/hidoki.db not found" >&2; exit 1; }
src=$(cd "$1" && pwd -P)
id=$(date +%Y%m%d-%H%M%S)-$$-$RANDOM

LOCK='mkdir "$DATA/.restore.lock" 2>/dev/null || { echo "another restore is running; if none is, remove $DATA/.restore.lock" >&2; exit 1; }'
UNLOCK='rmdir "$DATA/.restore.lock"'
SWAP='set -e
W="$DATA/.restore-$ID"; P="$DATA/.previous-$ID"
: > "$W/moves"
echo dir >> "$W/moves"; mkdir "$P"
for f in hidoki.db hidoki.db-wal hidoki.db-shm '"$LEGACY_DB $LEGACY_DB-wal $LEGACY_DB-shm"' files; do
  if [ -e "$DATA/$f" ]; then echo "out $f" >> "$W/moves"; mv "$DATA/$f" "$P/$f"; fi
done
for f in hidoki.db files; do echo "in $f" >> "$W/moves"; mv "$W/staging/$f" "$DATA/$f"; done
$HELPER verify "$DATA"'
ROLLBACK='W="$DATA/.restore-$ID"; P="$DATA/.previous-$ID"; ok=1
if [ -e "$W/moves" ]; then
  undo=$(sed -n "1!G;h;\$p" "$W/moves") || ok=0
  if [ "$ok" = 1 ]; then
    while read -r op f; do
      case "$op:$f" in
        :) ;;
        in:hidoki.db|in:'"$LEGACY_DB"'|in:files)
          if [ -e "$W/staging/$f" ]; then [ ! -e "$DATA/$f" ] || ok=0
          else rm -rf "$DATA/$f" || ok=0
          fi
          case "$f" in *.db) rm -f "$DATA/$f-wal" "$DATA/$f-shm" || ok=0 ;; esac ;;
        out:hidoki.db|out:hidoki.db-wal|out:hidoki.db-shm|out:'"$LEGACY_DB"'|out:'"$LEGACY_DB-wal"'|out:'"$LEGACY_DB-shm"'|out:files)
          if [ -e "$P/$f" ]; then
            if [ -e "$DATA/$f" ]; then ok=0; else mv "$P/$f" "$DATA/$f" || ok=0; fi
          elif [ ! -e "$DATA/$f" ]; then ok=0
          fi ;;
        dir:) [ ! -d "$P" ] || rmdir "$P" || ok=0 ;;
        *) ok=0 ;;
      esac
    done <<EOF
$undo
EOF
  fi
fi
[ "$ok" = 1 ] || { echo "rollback incomplete: the moves made are listed in $W/moves and the previous data is in $P" >&2; exit 1; }
rm -rf "$W"'
FINISH='rm -rf "$DATA/.restore-$ID"'

locked=""
release() { [ -z "$locked" ] || run "$UNLOCK" </dev/null || true; }
trap release EXIT
rolled_back() { echo "restore failed; $1" >&2; exit 1; }
stuck() { locked=""; echo "restore failed and the rollback did not finish; the lock stays until the data is checked" >&2; exit 1; }

data_dir=${HIDOKI_DATA_DIR:-$LEGACY_DATA_DIR}
if [ -n "$data_dir" ]; then
  [ -d "$data_dir" ] || { echo "$data_dir is not a directory" >&2; exit 1; }
  data=$(cd "$data_dir" && pwd -P)
  case "$src/" in "$data"/*) echo "backup directory is inside the data directory" >&2; exit 1;; esac
  case "$data/" in "$src"/*) echo "data directory is inside the backup directory" >&2; exit 1;; esac
  STAGE='set -e
W="$DATA/.restore-$ID"; mkdir "$W" "$W/staging"
db=hidoki.db; [ -f "$BACKUP/$db" ] || db='"$LEGACY_DB"'
cp -p "$BACKUP/$db" "$W/staging/hidoki.db"
if [ -d "$BACKUP/files" ]; then cp -pR "$BACKUP/files" "$W/staging/files"; else mkdir "$W/staging/files"; fi
$HELPER verify "$W/staging"'
  run() { DATA="$data" BACKUP="$src" ID="$id" HELPER="node $here/hidoki-backup.mjs" sh -c "$1"; }
  node "$here/hidoki-backup.mjs" verify "$src" >&2
  run "$LOCK"
  locked=1
  if run "$STAGE" && run "$SWAP"; then
    run "$FINISH"
    echo "restored from $src; previous data kept in $data/.previous-$id"
    exit 0
  fi
  run "$ROLLBACK" || stuck
  rolled_back "the live data is as it was"
fi

COUNT='set -- hidoki.db; [ -f hidoki.db ] || set -- '"$LEGACY_DB"'; [ ! -d files ] || set -- "$@" files
find "$@" -type f -exec stat -c %s {} + | awk "{n++; s+=\$1} END {print n+0 \" files, \" s+0 \" bytes\"}"'
PACK='cd "$BACKUP"; set -- hidoki.db; [ -f hidoki.db ] || set -- '"$LEGACY_DB"'; [ ! -d files ] || set -- "$@" files; tar -c "$@"'
UNPACK='set -e
W="$DATA/.restore-$ID"; S="$W/staging"; mkdir "$W" "$S"
tar -x -C "$S"
[ ! -f "$S/'"$LEGACY_DB"'" ] || [ -f "$S/hidoki.db" ] || mv "$S/'"$LEGACY_DB"'" "$S/hidoki.db"
[ -d "$S/files" ] || mkdir "$S/files"
got=$(cd "$S" && eval "$COUNT")
[ "$got" = "$EXPECT" ] || { echo "staged copy has $got, the backup has $EXPECT" >&2; exit 1; }
$HELPER verify "$S"'

cd "$here/.."
owner=$(ls -nd "$src" | awk '{print $3":"$4}')
expect=""
run() {
  docker compose run --rm -T --no-deps --user "$1" -v "$src":/backup:ro \
    -e DATA=/data -e BACKUP=/backup -e ID="$id" -e EXPECT="$expect" -e COUNT="$COUNT" -e HELPER="node scripts/hidoki-backup.mjs" \
    --entrypoint sh hidoki -c "$2"
}
release() { [ -z "$locked" ] || run node "$UNLOCK" </dev/null || true; }
healthy() {
  for _ in $(seq 1 30); do
    if docker compose exec -T hidoki node -e "fetch('http://127.0.0.1:'+process.env.HIDOKI_PORT+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

expect=$(run "$owner" '$HELPER verify "$BACKUP" >&2; cd "$BACKUP" && eval "$COUNT"' </dev/null)
case "$expect" in [1-9]*" files, "*" bytes") ;; *) echo "could not read the backup as its owner ($owner)" >&2; exit 1;; esac
run node "$LOCK" </dev/null
locked=1
if ! run "$owner" "$PACK" </dev/null | run node "$UNPACK"; then
  run node "$ROLLBACK" </dev/null || stuck
  rolled_back "the live data is as it was"
fi
echo "staged $expect" >&2
docker compose stop hidoki
if run node "$SWAP" </dev/null && docker compose up -d hidoki && healthy; then
  run node "$FINISH" </dev/null
  echo "restored from $src; previous data kept in /data/.previous-$id inside the volume"
  exit 0
fi
docker compose stop hidoki || true
run node "$ROLLBACK" </dev/null || stuck
docker compose up -d hidoki
rolled_back "previous data put back"
