CREATE TABLE import_id_map (
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  local_id INTEGER NOT NULL,
  created INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, kind, source_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX import_id_map_local ON import_id_map(source, kind, local_id);
