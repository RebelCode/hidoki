#!/usr/bin/env bash
# Usage: scripts/package-docker.sh <out.tar.gz>
# Builds the install bundle attached to each release: the compose file without its build step,
# .env.example, and the backup and restore scripts.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: package-docker.sh <out.tar.gz>" >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd -P)
out=$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

mkdir -p "$stage/hidoki/scripts"
grep -v '^    build: \.$' "$root/docker-compose.yml" > "$stage/hidoki/docker-compose.yml"
! grep -q 'build:' "$stage/hidoki/docker-compose.yml" || { echo "build step still in compose file" >&2; exit 1; }
cp "$root/.env.example" "$stage/hidoki/.env.example"
cp "$root/scripts/backup.sh" "$root/scripts/restore.sh" "$root/scripts/legacy.sh" "$root/scripts/hidoki-backup.mjs" "$stage/hidoki/scripts/"
chmod 755 "$stage/hidoki/scripts/"*.sh
tar -C "$stage" -czf "$out" hidoki
echo "$out"
