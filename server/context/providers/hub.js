// 人物中枢快照：活跃角色的最新状态投影 + 生效关系（源自故事事件账本）
// 数据由事件账本驱动（character_state_values / character_relations 投影表）
// 相关性排序（对齐 characters.js）：问题点名/别名 > 当前场景保尾登场 > 视角人物 > 最近更新
module.exports = {
  name: 'hub',
  title: '人物中枢快照（正典投影）',
  priority: 22,
  budget: 2400,
  build({ book, db, query, chapterId, narrativeScope }) {
    const { historicalStateText, containsSecretKeyword } = require('../../domain/narrativeScope');
    const { isRelationVisibleToViewer, computeDramaticIrony } = require('../../domain/epistemic');
    if (narrativeScope?.historical || narrativeScope?.branchId != null || narrativeScope?.isFlashback) {
      return historicalStateText(book.id, narrativeScope);
    }
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const viewerId = isPov ? Number(narrativeScope.viewerCharacterId) : null;
    const viewerState = isPov ? (narrativeScope.epistemic || null) : null;
    const secretKeywords = isPov && Array.isArray(viewerState?.secretKeywords)
      ? viewerState.secretKeywords
      : [];
    const rawStates = db.all(
      `SELECT c.id AS character_id, c.name, v.field_key, v.value_json, v.updated_at, d.label
       FROM character_state_values v
       JOIN characters c ON c.id = v.character_id AND c.book_id = v.book_id
       LEFT JOIN state_field_definitions d ON d.book_id = v.book_id AND d.field_key = v.field_key
       WHERE v.book_id = ?
       ORDER BY v.updated_at DESC, v.character_id`,
      [book.id]
    );
    const states = isPov
      ? rawStates.filter(row => {
        const key = `${row.character_id}:${row.field_key}`;
        if (viewerState?.hiddenStateKeys?.has(key)) return false;
        if (secretKeywords.length && containsSecretKeyword(`${row.label || row.field_key} ${row.value_json || ''}`, secretKeywords)) {
          return false;
        }
        return true;
      })
      : rawStates;
    const rawRels = db.all(
      `SELECT r.public_id, r.endpoint_a, r.endpoint_b, a.name AS an, b.name AS bn, t.forward_label,
              r.strength, r.polarity, r.secrecy, r.note
       FROM character_relations r
       JOIN characters a ON a.id = r.endpoint_a
       JOIN characters b ON b.id = r.endpoint_b
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.book_id = ? AND r.lifecycle = 'active'
       ORDER BY r.strength DESC LIMIT 50`,
      [book.id]
    );
    const rels = (isPov
      ? rawRels.filter(r => {
        if (viewerState && !isRelationVisibleToViewer(r, viewerState)) return false;
        if (secretKeywords.length && containsSecretKeyword(`${r.an} ${r.bn} ${r.forward_label || ''} ${r.note || ''}`, secretKeywords)) {
          return false;
        }
        return true;
      })
      : rawRels).slice(0, 30);
    const falseBeliefs = isPov ? (narrativeScope.epistemic?.falseBeliefs || []) : [];
    const suspectedBeliefs = isPov ? (narrativeScope.epistemic?.suspectedBeliefs || []) : [];
    const knownBeliefs = isPov ? (narrativeScope.epistemic?.knownBeliefs || []) : [];
    const secondOrderBeliefs = isPov ? (narrativeScope.epistemic?.secondOrderBeliefs || []) : [];
    let omniscientIronyItems = [];
    if (!isPov) {
      try {
        const irony = computeDramaticIrony(book.id, {
          ...(chapterId != null ? { chapter_id: chapterId } : {}),
          ...(narrativeScope?.branchId != null ? { branch_id: narrativeScope.branchId } : {}),
          ...(narrativeScope?.storyTimeOrder != null ? { story_time_order: narrativeScope.storyTimeOrder } : {}),
        });
        omniscientIronyItems = (irony?.items || [])
          .filter(item => item.irony_type === 'false_second_order_attribution'
            || item.irony_type === 'first_order_false_belief'
            || item.irony_type === 'asymmetric_secret')
          .slice(0, 5);
      } catch (_) {
        omniscientIronyItems = [];
      }
    }
    if (!states.length && !rels.length && !falseBeliefs.length && !suspectedBeliefs.length && !knownBeliefs.length && !secondOrderBeliefs.length && !omniscientIronyItems.length) return null;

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
    const ATTRIBUTED_STATUS_LABELS = {
      known: '已知晓',
      suspected: '怀疑',
      false_belief: '误信',
      unknown: '不知情',
    };
    const BUDGET = 2400;
    const appendWithinBudget = (header, baseLines, extraLines) => {
      const out = [...baseLines];
      let used = header.length + out.join('\n').length;
      for (const line of extraLines) {
        const cost = (out.length ? 1 : 0) + line.length;
        if (used + cost > BUDGET) break;
        out.push(line);
        used += cost;
      }
      return header + out.join('\n');
    };

    if (isPov) {
      const viewerName = narrativeScope.epistemic?.viewerName || `角色#${viewerId}`;
      const povHeader = `【视角认知（${viewerName}）】以下仅包含视角人物「${viewerName}」可见的状态、关系与主观认知，未见证事件与保密关系已由数据库隔离。\n`;
      for (const b of falseBeliefs) {
        if (b.belief_claim) lines.push(`${viewerName}当前确信：${b.belief_claim}`);
      }
      for (const b of suspectedBeliefs) {
        if (b.belief_claim) lines.push(`${viewerName}怀疑：${b.belief_claim}`);
      }
      for (const b of knownBeliefs) {
        if (b.belief_claim && b.subject_kind === 'fact') lines.push(`${viewerName}已知：${b.belief_claim}`);
      }
      const rankedSecondOrder = [...secondOrderBeliefs]
        .sort((a, b) => (
          charScore(b.about_character_id, b.about_character_name || '')
          - charScore(a.about_character_id, a.about_character_name || '')
        ))
        .slice(0, 8);
      const secondOrderLines = [];
      for (const b of rankedSecondOrder) {
        const aboutName = b.about_character_name || `角色#${b.about_character_id}`;
        const attrLabel = ATTRIBUTED_STATUS_LABELS[b.attributed_status] || b.attributed_status || '认知';
        const claim = b.belief_claim || b.fact_key;
        if (claim) {
          secondOrderLines.push(`${viewerName}认为${aboutName}${attrLabel}：${claim}`);
        }
      }
      return appendWithinBudget(povHeader, lines, secondOrderLines);
    }
    const canonHeader = '【正典】以下由正式故事事件投影生成，是人物当前状态与关系的唯一权威来源。\n';
    const ironyLines = [];
    for (const item of omniscientIronyItems) {
      if (item.irony_type === 'false_second_order_attribution') {
        const attrLabel = ATTRIBUTED_STATUS_LABELS[item.attributed_status] || item.attributed_status;
        const actualLabel = ATTRIBUTED_STATUS_LABELS[item.actual_status] || item.actual_status;
        ironyLines.push(`【认知偏差】${item.holder_name || `#${item.holder_character_id}`}以为${item.about_character_name || `#${item.about_character_id}`}${attrLabel}（${item.fact_key}），实际为${actualLabel}`);
      } else if (item.irony_type === 'first_order_false_belief') {
        ironyLines.push(`【戏剧反讽】${item.character_name || `#${item.character_id}`}误信：${item.belief_claim || item.fact_key}`);
      } else if (item.irony_type === 'asymmetric_secret') {
        const knowNames = (item.knowers || []).slice(0, 3).map(k => k.name).join('、');
        const ignNames = (item.ignorant || []).slice(0, 3).map(k => k.name).join('、');
        ironyLines.push(`【信息差】${item.fact_key}：知情(${knowNames || '无'}) / 不知情(${ignNames || '无'})`);
      }
    }
    return appendWithinBudget(canonHeader, lines, ironyLines);
  },
};
