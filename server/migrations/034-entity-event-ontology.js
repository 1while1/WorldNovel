const version = 'entity_event_ontology_v1';
const checksum = 'sha256:entity-event-ontology-v1-20261223-01';

function now() {
  return new Date().toISOString();
}

const DEFAULT_STATE_FIELD_OPTIONS = {
  life_status: ['存活', '失踪', '假死', '死亡', '未知'],
  health: ['正常', '健康', '完好', '康健', '康复', '轻伤', '受伤', '重伤', '虚弱', '疲惫', '昏迷', '濒死'],
  power_level: ['凡人', '初阶', '中阶', '高阶', '巅峰', '超凡'],
};

const DEFAULT_ENTITY_FIELDS = [
  // item
  ['item', 'holder', '持有者', 'entity_ref', [], 'character', 10],
  ['item', 'location', '所在位置', 'entity_ref', [], 'location', 20],
  ['item', 'status', '物品状态', 'enum', ['完好', '受损', '损毁', '遗失', '封印'], '', 30],
  // location
  ['location', 'status', '地点状态', 'enum', ['正常', '戒严', '战乱', '废弃', '毁灭'], '', 10],
  ['location', 'controller', '控制阵营', 'entity_ref', [], 'faction', 20],
  ['location', 'accessibility', '可达性', 'enum', ['开放', '受限', '封锁', '隐秘'], '', 30],
  // faction
  ['faction', 'status', '阵营状态', 'enum', ['活跃', '蛰伏', '分裂', '覆灭'], '', 10],
  ['faction', 'leader', '领袖', 'entity_ref', [], 'character', 20],
  ['faction', 'headquarters', '驻地', 'entity_ref', [], 'location', 30],
  ['faction', 'power_tier', '势力层级', 'level', ['微弱', '地方', '区域', '顶尖', '霸主'], '', 40],
  // rule
  ['rule', 'status', '规则状态', 'enum', ['生效', '受限', '失效', '被打破'], '', 10],
  ['rule', 'scope', '适用范围', 'text', [], '', 20],
  // lore
  ['lore', 'status', '传闻状态', 'enum', ['流传', '证实', '存疑', '证伪'], '', 10],
  ['lore', 'source', '出处', 'text', [], '', 20],
];

const DEFAULT_WORLD_RULES = [
  [
    'enum_membership',
    '枚举值成员约束',
    '所有 enum/level 类型字段的新值必须在已定义的候选项列表内。',
    'enum_membership',
    {},
    'block',
    'high',
  ],
  [
    'unique_item_owner',
    '唯一物品单持有者约束',
    '标记为唯一（is_unique=1）的物品实体在任意时刻至多只能有一位持有者。',
    'unique_item_owner',
    {},
    'block',
    'high',
  ],
  [
    'entity_ref_exists',
    '实体引用有效性约束',
    'entity_ref 类型字段的值必须指向本书中存在且未归档的目标实体或人物。',
    'entity_ref_exists',
    {},
    'block',
    'high',
  ],
  [
    'life_status_guard',
    '已故人物行动守卫',
    '生存状态为死亡的人物不能变更位置、目标或持有物，除非同一事件将其复活。',
    'life_status_guard',
    { dead_values: ['死亡', 'dead'], blocked_fields: ['location', 'goal', 'possession'] },
    'block',
    'high',
  ],
];

function hasTable(db, name) {
  return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
}

function tableSql(db, name) {
  const row = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return row ? String(row.sql || '') : '';
}

function createOntologyTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('location','faction','item','rule','lore')),
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      parent_entity_id INTEGER REFERENCES world_entities(id) ON DELETE SET NULL,
      is_unique INTEGER NOT NULL DEFAULT 0 CHECK(is_unique IN (0, 1)),
      legacy_world_entry_id INTEGER REFERENCES world_entries(id) ON DELETE SET NULL,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_world_entities_book_type
      ON world_entities(book_id, entity_type, archived_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_world_entities_legacy
      ON world_entities(book_id, legacy_world_entry_id)
      WHERE legacy_world_entry_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_world_entities_parent
      ON world_entities(parent_entity_id);

    CREATE TABLE IF NOT EXISTS entity_field_definitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('location','faction','item','rule','lore')),
      field_key TEXT NOT NULL,
      label TEXT NOT NULL,
      value_type TEXT NOT NULL CHECK(value_type IN ('text','enum','list','level','entity_ref')),
      options_json TEXT NOT NULL DEFAULT '[]',
      ref_target_type TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, entity_type, field_key)
    );

    CREATE TABLE IF NOT EXISTS entity_state_values (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      entity_id INTEGER NOT NULL REFERENCES world_entities(id) ON DELETE CASCADE,
      field_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      source_event_id INTEGER NOT NULL REFERENCES story_events(id),
      last_event_id INTEGER NOT NULL REFERENCES story_events(id),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, entity_id, field_key)
    );
    CREATE INDEX IF NOT EXISTS idx_entity_state_values_entity
      ON entity_state_values(book_id, entity_id);

    CREATE TABLE IF NOT EXISTS world_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      rule_key TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      rule_type TEXT NOT NULL CHECK(rule_type IN ('enum_membership','unique_item_owner','entity_ref_exists','life_status_guard','custom_guard')),
      config_json TEXT NOT NULL DEFAULT '{}',
      enforcement TEXT NOT NULL DEFAULT 'block' CHECK(enforcement IN ('block','warn')),
      severity TEXT NOT NULL DEFAULT 'high' CHECK(severity IN ('high','medium','low')),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, rule_key)
    );
    CREATE INDEX IF NOT EXISTS idx_world_rules_book_enabled
      ON world_rules(book_id, enabled, rule_type);
  `);
}

function rebuildStoryEventChanges(db) {
  if (!hasTable(db, 'story_event_changes')) return;
  const sql = tableSql(db, 'story_event_changes');
  if (sql.includes("'world_entity_state'") && sql.includes("'thread_transition'") && sql.includes("'plot_event'")) {
    return;
  }
  db.exec(`
    DROP TABLE IF EXISTS story_event_changes_ontology_new;
    CREATE TABLE story_event_changes_ontology_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO story_event_changes_ontology_new (
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM story_event_changes;
    DROP TABLE story_event_changes;
    ALTER TABLE story_event_changes_ontology_new RENAME TO story_event_changes;
    CREATE INDEX IF NOT EXISTS idx_event_changes_subject
      ON story_event_changes(book_id, change_kind, subject_ref, field_key, event_id);
  `);
}

function rebuildEventProposalChanges(db) {
  if (!hasTable(db, 'event_proposal_changes')) return;
  const sql = tableSql(db, 'event_proposal_changes');
  if (sql.includes("'world_entity_state'") && sql.includes("'thread_transition'") && sql.includes("'plot_event'")) {
    return;
  }
  db.exec(`
    DROP TABLE IF EXISTS event_proposal_changes_ontology_new;
    CREATE TABLE event_proposal_changes_ontology_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id INTEGER NOT NULL REFERENCES event_proposals(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO event_proposal_changes_ontology_new (
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM event_proposal_changes;
    DROP TABLE event_proposal_changes;
    ALTER TABLE event_proposal_changes_ontology_new RENAME TO event_proposal_changes;
  `);
}

function rebuildProjectionWatermarks(db) {
  if (!hasTable(db, 'projection_watermarks')) return;
  const sql = tableSql(db, 'projection_watermarks');
  if (sql.includes("'world_entities'") && sql.includes("'story_threads'")) {
    return;
  }
  db.exec(`
    DROP TABLE IF EXISTS projection_watermarks_ontology_new;
    CREATE TABLE projection_watermarks_ontology_new (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      projection_name TEXT NOT NULL CHECK(projection_name IN ('character_state','relations','world_entities','story_threads')),
      last_event_id INTEGER NOT NULL DEFAULT 0,
      rebuilt_at TEXT,
      checksum TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (book_id, projection_name)
    );
    INSERT INTO projection_watermarks_ontology_new (
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    )
    SELECT
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    FROM projection_watermarks;
    DROP TABLE projection_watermarks;
    ALTER TABLE projection_watermarks_ontology_new RENAME TO projection_watermarks;
  `);
}

function rebuildStateFieldDefinitions(db) {
  if (!hasTable(db, 'state_field_definitions')) return;
  const sql = tableSql(db, 'state_field_definitions');
  const cols = db.all('PRAGMA table_info(state_field_definitions)').map(c => c.name);
  if (sql.includes("'entity_ref'") && cols.includes('ref_target_type')) {
    return;
  }
  db.exec(`
    DROP TABLE IF EXISTS state_field_definitions_ontology_new;
    CREATE TABLE state_field_definitions_ontology_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      field_key TEXT NOT NULL,
      label TEXT NOT NULL,
      value_type TEXT NOT NULL CHECK(value_type IN ('text','enum','list','level','entity_ref')),
      options_json TEXT NOT NULL DEFAULT '[]',
      ref_target_type TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, field_key)
    );
    INSERT INTO state_field_definitions_ontology_new (
      id, book_id, field_key, label, value_type, options_json, ref_target_type,
      enabled, sort_order, created_at, updated_at
    )
    SELECT
      id, book_id, field_key, label, value_type, options_json, '',
      enabled, sort_order, created_at, updated_at
    FROM state_field_definitions;
    DROP TABLE state_field_definitions;
    ALTER TABLE state_field_definitions_ontology_new RENAME TO state_field_definitions;
  `);
}

function populateDefaultStateFieldOptions(db, bookId) {
  const time = now();
  for (const [fieldKey, options] of Object.entries(DEFAULT_STATE_FIELD_OPTIONS)) {
    db.run(
      `UPDATE state_field_definitions
       SET options_json = ?, updated_at = ?
       WHERE book_id = ? AND field_key = ? AND (options_json = '[]' OR TRIM(options_json) = '')`,
      [JSON.stringify(options), time, bookId, fieldKey]
    );
  }
}

function seedBookOntology(db, bookId) {
  if (!hasTable(db, 'world_entities') || !hasTable(db, 'entity_field_definitions') || !hasTable(db, 'world_rules')) {
    return;
  }
  const time = now();
  populateDefaultStateFieldOptions(db, bookId);
  for (const [entityType, fieldKey, label, valueType, options, refTargetType, sortOrder] of DEFAULT_ENTITY_FIELDS) {
    db.run(
      `INSERT OR IGNORE INTO entity_field_definitions
       (book_id, entity_type, field_key, label, value_type, options_json, ref_target_type, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [bookId, entityType, fieldKey, label, valueType, JSON.stringify(options), refTargetType, sortOrder, time, time]
    );
  }
  for (const [ruleKey, name, description, ruleType, config, enforcement, severity] of DEFAULT_WORLD_RULES) {
    db.run(
      `INSERT OR IGNORE INTO world_rules
       (book_id, rule_key, name, description, rule_type, config_json, enforcement, severity, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [bookId, ruleKey, name, description, ruleType, JSON.stringify(config), enforcement, severity, time, time]
    );
  }
  for (const projection of ['world_entities', 'story_threads']) {
    db.run(
      `INSERT OR IGNORE INTO projection_watermarks
       (book_id, projection_name, last_event_id, checksum)
       VALUES (?, ?, 0, '')`,
      [bookId, projection]
    );
  }
}

function migrateLegacyWorldEntries(db) {
  if (!hasTable(db, 'world_entries') || !hasTable(db, 'world_entities')) return;
  const time = now();
  const rows = db.all(
    `SELECT w.id, w.book_id, w.title, w.content
     FROM world_entries w
     JOIN books b ON b.id = w.book_id
     ORDER BY w.id`
  );
  for (const row of rows) {
    db.run(
      `INSERT OR IGNORE INTO world_entities
       (book_id, entity_type, name, summary, parent_entity_id, is_unique, legacy_world_entry_id, archived_at, created_at, updated_at)
       VALUES (?, 'lore', ?, ?, NULL, 0, ?, NULL, ?, ?)`,
      [row.book_id, String(row.title || '').trim() || `条目 #${row.id}`, String(row.content || ''), row.id, time, time]
    );
  }
}

function up(db) {
  createOntologyTables(db);
  rebuildStoryEventChanges(db);
  rebuildEventProposalChanges(db);
  rebuildProjectionWatermarks(db);
  rebuildStateFieldDefinitions(db);
  migrateLegacyWorldEntries(db);
  for (const book of db.all('SELECT id FROM books')) {
    seedBookOntology(db, book.id);
  }
}

module.exports = {
  version,
  checksum,
  up,
  seedBookOntology,
  DEFAULT_STATE_FIELD_OPTIONS,
  DEFAULT_ENTITY_FIELDS,
  DEFAULT_WORLD_RULES,
};
