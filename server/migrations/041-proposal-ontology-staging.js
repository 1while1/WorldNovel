const version = 'proposal_ontology_staging_v1';
const checksum = 'sha256:proposal-ontology-staging-v1-20261223-01';

function hasColumn(db, table, column) {
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function extendEventProposalsForOntologyStaging(db) {
  const tableRow = db.get(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_proposals'"
  );
  if (!tableRow) return;
  addColumnIfMissing(db, 'event_proposals', 'suggested_scene_json', 'TEXT');
  addColumnIfMissing(db, 'event_proposals', 'belief_changes_json', "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(db, 'event_proposals', 'causal_edges_json', "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(db, 'event_proposals', 'evidence_anchor', "TEXT NOT NULL DEFAULT ''");
}

function up(db) {
  extendEventProposalsForOntologyStaging(db);
}

module.exports = { version, checksum, up };
