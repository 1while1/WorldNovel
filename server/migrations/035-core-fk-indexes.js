const version = 'core_fk_indexes_v1';
const checksum = 'sha256:core-fk-indexes-v1-20261223-01';

// 核心外键与排序列索引：chapters / volumes / characters / world_entries /
// story_event_changes / event_proposal_changes 此前缺少按外键（及排序键）检索的
// 二级索引，多书场景下列表查询与账本详情每次均触发全表 SCAN（及临时 B-tree 排序）。
// 走版本化迁移而非仅改 SCHEMA，确保存量库首次升级落盘并自动备份，后续启动幂等不置脏。
function up(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_chapters_book_sort ON chapters(book_id, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_chapters_volume ON chapters(volume_id);
    CREATE INDEX IF NOT EXISTS idx_volumes_book_sort ON volumes(book_id, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_characters_book ON characters(book_id);
    CREATE INDEX IF NOT EXISTS idx_world_entries_book ON world_entries(book_id);
    CREATE INDEX IF NOT EXISTS idx_story_event_changes_event ON story_event_changes(event_id, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_event_proposal_changes_proposal ON event_proposal_changes(proposal_id, sort_order, id);
  `);
}

module.exports = { version, checksum, up };
