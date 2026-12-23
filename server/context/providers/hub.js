// 人物中枢快照：活跃角色的最新状态投影 + 生效关系（源自故事事件账本）
// 数据由事件账本驱动（character_state_values / character_relations 投影表）
// 相关性排序（对齐 characters.js）：问题点名/别名 > 当前场景保尾登场 > 视角人物 > 最近更新
module.exports = {
  name: 'hub',
  title: '人物中枢快照（正典投影）',
  priority: 22,
  budget: 2400,
  build({ book, db, query, chapterId, narrativeScope }) {
    if (narrativeScope?.historical) return require('../../domain/narrativeScope').historicalStateText(book.id, narrativeScope);
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const viewerId = isPov ? Number(narrativeScope.viewerCharacterId) : null;
    const states = isPov
      ? db.all(
        `SELECT c.id AS character_id, c.name, v.field_key, v.value_json, v.updated_at, d.label
         FROM character_state_values v
         JOIN characters c ON c.id = v.character_id AND c.book_id = v.book_id
         LEFT JOIN state_field_definitions d ON d.book_id = v.book_id AND d.field_key = v.field_key
         WHERE v.book_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM character_beliefs cb
             WHERE cb.book_id = v.book_id AND cb.character_id = ?
               AND cb.subject_kind = 'character_state'
               AND cb.subject_ref = (CAST(v.character_id AS TEXT) || ':' || v.field_key)
               AND cb.status IN ('unknown', 'false_belief')
           )
         ORDER BY v.updated_at DESC, v.character_id`,
        [book.id, viewerId]
      )
      : db.all(
        `SELECT c.id AS character_id, c.name, v.field_key, v.value_json, v.updated_at, d.label
         FROM character_state_values v
         JOIN characters c ON c.id = v.character_id AND c.book_id = v.book_id
         LEFT JOIN state_field_definitions d ON d.book_id = v.book_id AND d.field_key = v.field_key
         WHERE v.book_id = ?
         ORDER BY v.updated_at DESC, v.character_id`,
        [book.id]
      );
    const rels = isPov
      ? db.all(
        `SELECT r.endpoint_a, r.endpoint_b, a.name AS an, b.name AS bn, t.forward_label,
                r.strength, r.polarity, r.secrecy, r.note
         FROM character_relations r
         JOIN characters a ON a.id = r.endpoint_a
         JOIN characters b ON b.id = r.endpoint_b
         JOIN relation_type_definitions t ON t.id = r.relation_type_id
         WHERE r.book_id = ? AND r.lifecycle = 'active'
           AND (
             r.secrecy != 'secret'
             OR EXISTS (
               SELECT 1 FROM character_beliefs cb
               WHERE cb.book_id = r.book_id AND cb.character_id = ?
                 AND cb.subject_kind = 'relation' AND cb.subject_ref = r.public_id
                 AND cb.status IN ('known', 'suspected')
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM character_beliefs cb
             WHERE cb.book_id = r.book_id AND cb.character_id = ?
               AND cb.subject_kind = 'relation' AND cb.subject_ref = r.public_id
               AND cb.status IN ('unknown', 'false_belief')
           )
         ORDER BY r.strength DESC LIMIT 30`,
        [book.id, viewerId, viewerId]
      )
      : db.all(
        `SELECT r.endpoint_a, r.endpoint_b, a.name AS an, b.name AS bn, t.forward_label,
                r.strength, r.polarity, r.secrecy, r.note
         FROM character_relations r
         JOIN characters a ON a.id = r.endpoint_a
         JOIN characters b ON b.id = r.endpoint_b
         JOIN relation_type_definitions t ON t.id = r.relation_type_id
         WHERE r.book_id = ? AND r.lifecycle = 'active'
         ORDER BY r.strength DESC LIMIT 30`,
        [book.id]
      );
    const falseBeliefs = isPov ? (narrativeScope.epistemic?.falseBeliefs || []) : [];
    const suspectedBeliefs = isPov ? (narrativeScope.epistemic?.suspectedBeliefs || []) : [];
    const knownBeliefs = isPov ? (narrativeScope.epistemic?.knownBeliefs || []) : [];
    if (!states.length && !rels.length && !falseBeliefs.length && !suspectedBeliefs.length && !knownBeliefs.length) return null;

    // 多信号场景相关性打分（与 characters.js 一致：query 点名/别名 > 当前章保尾登场 > 视角本人）
    const q = String(query || '');
    const current = chapterId
      ? db.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [chapterId, book.id])
      : null;
    const sceneText = current ? String(current.content || '').slice(-4000) : '';
    const aliasesByChar = new Map();
    for (const row of db.all('SELECT character_id, alias FROM character_aliases WHERE book_id = ?', [book.id])) {
      if (!row.alias) continue;
      if (!aliasesByChar.has(row.character_id)) aliasesByChar.set(row.character_id, []);
      aliasesByChar.get(row.character_id).push(row.alias);
    }
    const charScore = (charId, name) => {
      const aliases = aliasesByChar.get(charId) || [];
      const named = Boolean(q && (q.includes(name) || aliases.some(a => q.includes(a))));
      const onStage = Boolean(sceneText && (sceneText.includes(name) || aliases.some(a => sceneText.includes(a))));
      const viewerBonus = isPov && Number(charId) === viewerId ? 1 : 0;
      return (named ? 4 : 0) + (onStage ? 2 : 0) + viewerBonus;
    };

    const byChar = new Map();
    for (const row of states) {
      let entry = byChar.get(row.character_id);
      if (!entry) {
        entry = {
          characterId: row.character_id,
          name: row.name,
          latestUpdatedAt: String(row.updated_at || ''),
          score: charScore(row.character_id, row.name),
          fields: [],
        };
        byChar.set(row.character_id, entry);
      } else if (String(row.updated_at || '') > entry.latestUpdatedAt) {
        entry.latestUpdatedAt = String(row.updated_at || '');
      }
      let value = row.value_json;
      try { value = JSON.parse(row.value_json); } catch (_) { /* 保持原值 */ }
      const rendered = Array.isArray(value) ? value.join('、') : String(value == null ? '' : value);
      if (rendered) entry.fields.push(`${row.label || row.field_key}=${rendered}`);
    }
    const rankedChars = [...byChar.values()]
      .filter(entry => entry.fields.length > 0)
      .sort((a, b) =>
        (b.score - a.score)
        || b.latestUpdatedAt.localeCompare(a.latestUpdatedAt)
        || (Number(a.characterId) - Number(b.characterId))
      );

    const lines = rankedChars.map(entry => `${entry.name}：${entry.fields.join('；')}`);

    const rankedRels = [...rels].sort((a, b) => {
      const sa = charScore(a.endpoint_a, a.an) + charScore(a.endpoint_b, a.bn);
      const sb = charScore(b.endpoint_a, b.an) + charScore(b.endpoint_b, b.bn);
      return (sb - sa) || (Number(b.strength || 0) - Number(a.strength || 0));
    }).slice(0, 20);

    const POLARITY = { positive: '正向', neutral: '中性', negative: '负向', mixed: '复杂' };
    for (const r of rankedRels) {
      const label = r.forward_label || '关联';
      const secret = r.secrecy === 'secret' ? '，保密' : '';
      const note = r.note ? `，${r.note}` : '';
      lines.push(`${r.an} 与 ${r.bn}：${label}（强度${r.strength}，${POLARITY[r.polarity] || r.polarity}${secret}${note}）`);
    }
    if (isPov) {
      const viewerName = narrativeScope.epistemic?.viewerName || `角色#${viewerId}`;
      for (const b of falseBeliefs) {
        if (b.belief_claim) lines.push(`${viewerName}当前确信：${b.belief_claim}`);
      }
      for (const b of suspectedBeliefs) {
        if (b.belief_claim) lines.push(`${viewerName}怀疑：${b.belief_claim}`);
      }
      for (const b of knownBeliefs) {
        if (b.belief_claim && b.subject_kind === 'fact') lines.push(`${viewerName}已知：${b.belief_claim}`);
      }
      return `【视角认知（${viewerName}）】以下仅包含视角人物「${viewerName}」可见的状态、关系与主观认知，未见证事件与保密关系已由数据库隔离。\n` + lines.join('\n');
    }
    return '【正典】以下由正式故事事件投影生成，是人物当前状态与关系的唯一权威来源。\n' + lines.join('\n');
  },
};
