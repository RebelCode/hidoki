# The names from before the rename to Hidoki that backup.sh and restore.sh still accept. Sourced by both.

# Data dirs and backups from before the rename hold this database file instead of hidoki.db.
LEGACY_DB=filo.db
# Host-mode setups from before the rename may still name the data directory with the old variable.
LEGACY_DATA_DIR=${FILO_DATA_DIR:-}
