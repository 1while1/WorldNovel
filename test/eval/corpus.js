const { seedBook } = require('../../server/migrations/001-character-hub');
const { seedEntityFieldDefinitions } = require('../../server/migrations/034-entity-event-ontology');
const anchors = require('../../server/evidence/anchors');
const { revision } = require('../../server/evidence/draftLexical');

// 100% independently invented synthetic sci-fi/maritime-chronicle cast & world fixtures.
// Zero private manuscript content, zero real credentials, zero external dependencies.
const SYNTHETIC_CHARACTERS = [
  { name: '林栖舟', alias: '栖舟', role: '主角', intro: '青岚星港的见习航图师，擅长解读星潮航标。', location: '青岚星港' },
  { name: '陆寒川', alias: '寒川', role: '主角', intro: '远航观测塔的首席领航员，性格沉稳。', location: '北极星哨站' },
  { name: '苏微澜', alias: '微澜', role: '核心配角', intro: '潮汐档案局的古籍修复师，掌管星港密档。', location: '青岚星港' },
  { name: '周砚青', alias: '砚青', role: '核心配角', intro: '灰帆商会的资深舵手，熟悉外海暗礁航线。', location: '南珊瑚港' },
  { name: '沈明曜', alias: '明曜', role: '关键导师', intro: '老一代星象钟匠人，第十二章因观测事故身亡。', location: '青岚星港' },
  { name: '顾长风', alias: '长风', role: '配角', intro: '灯塔防卫队副队长，负责星港巡防。', location: '青岚星港' },
  { name: '谢知遥', alias: '知遥', role: '配角', intro: '云巅天文台的情报抄录员。', location: '云巅天文台' },
  { name: '许青梧', alias: '青梧', role: '配角', intro: '深潜艇维修师，精通晶核冷凝管。', location: '南珊瑚港' },
  { name: '白露生', alias: '露生', role: '配角', intro: '北极星哨站的通讯译电员。', location: '北极星哨站' },
  { name: '程景明', alias: '景明', role: '配角', intro: '青岚商港税务官，为人谨慎。', location: '青岚星港' },
  { name: '唐挽星', alias: '挽星', role: '配角', intro: '星潮信使，往返于三座星港之间。', location: '南珊瑚港' },
  { name: '何清晏', alias: '清晏', role: '配角', intro: '潮汐档案局副局长，主张封存旧航图。', location: '青岚星港' },
  { name: '秦越泽', alias: '越泽', role: '配角', intro: '灰帆商会护航队队长。', location: '南珊瑚港' },
  { name: '温言川', alias: '言川', role: '配角', intro: '海雾药坊的草药师。', location: '青岚星港' },
  { name: '江临月', alias: '临月', role: '配角', intro: '云巅天文台首席历算师。', location: '云巅天文台' },
  { name: '叶知秋', alias: '知秋', role: '配角', intro: '老灯塔看守，熟知星港旧闻。', location: '青岚星港' },
  { name: '宋闻野', alias: '闻野', role: '配角', intro: '极地勘探队绘图员。', location: '北极星哨站' },
  { name: '孟辞雪', alias: '辞雪', role: '配角', intro: '星港机械工坊学徒。', location: '青岚星港' },
  { name: '纪星河', alias: '星河', role: '配角', intro: '南珊瑚港造船厂总工。', location: '南珊瑚港' },
  { name: '杜若寒', alias: '若寒', role: '配角', intro: '星海巡航舰大副。', location: '北极星哨站' },
  { name: '方以澄', alias: '以澄', role: '配角', intro: '潮汐观测站声呐操作员。', location: '青岚星港' },
  { name: '魏安澜', alias: '安澜', role: '配角', intro: '灰帆商会账房总管。', location: '南珊瑚港' },
  { name: '姜南枝', alias: '南枝', role: '配角', intro: '云巅天文台见习观测员。', location: '云巅天文台' },
  { name: '梁归远', alias: '归远', role: '配角', intro: '退役领航员，现居青岚酒馆。', location: '青岚星港' },
];

const SYNTHETIC_WORLD_ENTITIES = [
  // Locations (10)
  { type: 'location', name: '青岚星港', summary: '东海主枢纽星港，建于潮汐礁群之上。', isUnique: 0 },
  { type: 'location', name: '北极星哨站', summary: '极北冰原上的高纬度观测哨站，距青岚星港千里之遥。', isUnique: 0 },
  { type: 'location', name: '南珊瑚港', summary: '南方暖流交汇处的贸易与修船港。', isUnique: 0 },
  { type: 'location', name: '云巅天文台', summary: '坐落于群峰之巅的历算与星图总署。', isUnique: 0 },
  { type: 'location', name: '潮汐档案局', summary: '青岚星港内封存百年航图与密档的石堡。', isUnique: 0 },
  { type: 'location', name: '沉星海沟', summary: '外海深处磁场紊乱的禁航水域。', isUnique: 0 },
  { type: 'location', name: '镜湖船坞', summary: '南珊瑚港的秘密深潜艇组装船坞。', isUnique: 0 },
  { type: 'location', name: '灰岩灯塔', summary: '青岚星港外围最古老的导航灯塔。', isUnique: 0 },
  { type: 'location', name: '冰晶回廊', summary: '北极星哨站地下的地热通讯隧道。', isUnique: 0 },
  { type: 'location', name: '星砂集市', summary: '青岚星港黄昏开放的零件与海图市集。', isUnique: 0 },
  // Factions (6)
  { type: 'faction', name: '星港领航公会', summary: '统筹各星港航线与星潮预警的自治公会。', isUnique: 0 },
  { type: 'faction', name: '潮汐档案学会', summary: '负责整理、封存与核验历史航图的学术机构。', isUnique: 0 },
  { type: 'faction', name: '灰帆商会', summary: '掌控南方远洋货运的商船联盟。', isUnique: 0 },
  { type: 'faction', name: '北境守望团', summary: '驻守北极星哨站的极地观测与防卫组织。', isUnique: 0 },
  { type: 'faction', name: '云巅历算院', summary: '修订星历与预测大潮汐周期的科研院所。', isUnique: 0 },
  { type: 'faction', name: '深渊勘探队', summary: '专攻沉星海沟水下遗迹的民间探险队。', isUnique: 0 },
  // Unique Items (6)
  { type: 'item', name: '青铜星象仪', summary: '唯一传世星潮定位仪，可校准沉星海沟磁偏角。', isUnique: 1 },
  { type: 'item', name: '银纹潮汐钥', summary: '开启潮汐档案局深层密库的唯一主钥匙。', isUnique: 1 },
  { type: 'item', name: '霜核罗盘', summary: '北境守望团特制的唯一低温防磁罗盘。', isUnique: 1 },
  { type: 'item', name: '琥珀星图匣', summary: '封存古代主航道坐标的唯一密封匣。', isUnique: 1 },
  { type: 'item', name: '赤铜听涛筒', summary: '可辨识海底晶脉共振的唯一声学仪。', isUnique: 1 },
  { type: 'item', name: '玄石印章', summary: '星港领航公会首席签发密令的唯一印信。', isUnique: 1 },
  // Rules (5)
  { type: 'rule', name: '大潮禁航令', summary: '朔望大潮期间未经领航公会签印不得驶入沉星海沟。', isUnique: 0 },
  { type: 'rule', name: '密档双钥制', summary: '开启深层档案库须由档案师与公会代表共同验印。', isUnique: 0 },
  { type: 'rule', name: '冰原静默协议', summary: '极光暴期间北极星哨站全面关闭无线电广播。', isUnique: 0 },
  { type: 'rule', name: '星港宵禁律', summary: '午夜钟响后码头泊位禁止非值守船只离港。', isUnique: 0 },
  { type: 'rule', name: '古器登记制', summary: '所有唯一级星象古器易主须在二十四小时内报备。', isUnique: 0 },
  // Lore (5)
  { type: 'lore', name: '第一次星潮偏移', summary: '八十年前磁极微移导致旧外海航线全部失效。', isUnique: 0 },
  { type: 'lore', name: '双月共振周期', summary: '每十二年出现一次的极端海潮窗口。', isUnique: 0 },
  { type: 'lore', name: '沉星遗迹铭文', summary: '海底石碑记载的古代星港导航序列。', isUnique: 0 },
  { type: 'lore', name: '灰帆古契', summary: '灰帆商会与领航公会签署的百年互助条款。', isUnique: 0 },
  { type: 'lore', name: '极光回声现象', summary: '高纬度电离层反射远方低频信号的奇观。', isUnique: 0 },
];

const SYNTHETIC_THREADS = [
  { title: '青铜星象仪失窃案', type: 'mystery', status: 'open', importance: 'critical', summary: '追查星象仪在风暴夜失踪的幕后线索。' },
  { title: '沉星海沟新航道勘测', type: 'plan', status: 'progressing', importance: 'high', summary: '在双月共振周期前绘制安全穿越航图。' },
  { title: '潮汐密库第二道暗锁', type: 'foreshadow', status: 'open', importance: 'high', summary: '档案局深层石门后隐藏的旧航图真伪。' },
  { title: '北极星哨站失联电报', type: 'mystery', status: 'progressing', importance: 'high', summary: '破译极光暴前发出的残缺加密电码。' },
  { title: '灰帆商会走私晶核传闻', type: 'promise', status: 'open', importance: 'normal', summary: '核查南珊瑚港暗夜货船的真实舱单。' },
  { title: '老匠人遗留星象笔记', type: 'foreshadow', status: 'open', importance: 'high', summary: '整理沈明曜生前留下的潮汐校准手稿。' },
];

function clampChapterCount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 36;
  return Math.max(20, Math.min(100, Math.floor(n)));
}

function buildSyntheticChapterText(chNum, totalChapters, ctx) {
  const volIdx = chNum <= Math.floor(totalChapters / 3) ? 1 : (chNum <= Math.floor((totalChapters * 2) / 3) ? 2 : 3);
  const cA = SYNTHETIC_CHARACTERS[(chNum - 1) % 6];
  const cB = SYNTHETIC_CHARACTERS[(chNum + 2) % 12];
  const loc = SYNTHETIC_WORLD_ENTITIES[(chNum - 1) % 10];
  const extChANum = Math.min(24, Math.max(1, totalChapters - 1));
  const extChBNum = Math.min(30, Math.max(1, totalChapters));

  if (chNum === 6) {
    return [
      `第六章开始时，${ctx.protagonistName}在青岚星港灯塔下清点航图，并与${ctx.archivistName}约定核对旧年潮汐记录。`,
      `午后风起，${ctx.mentorName}将传世的青铜星象仪正式托付给${ctx.protagonistName}，嘱咐他务必在共振周期前校准刻度。`,
      `二人随后确认「沉星海沟新航道勘测」进入实地测绘阶段，${ctx.guardName}在塔门外全程目击了交接仪式。`,
    ].join('\n\n');
  }
  if (chNum === 12) {
    return [
      `第十二章深夜，灰岩灯塔突遭强磁暴袭击，${ctx.mentorName}为抢修主灯阵而力竭身亡。`,
      `${ctx.protagonistName}与${ctx.archivistName}赶到塔顶时，只寻获了老匠人留下的半卷星象笔记。`,
      `青岚星港全城鸣钟致哀，「老匠人遗留星象笔记」由此成为破解星潮偏移的关键线索。`,
    ].join('\n\n');
  }
  if (chNum === 18) {
    return [
      `第十八章，${ctx.navigatorName}在北极星哨站破译了极光回声中的坐标，决定与${ctx.smugglerName}暂时缔结护航盟约。`,
      `南珊瑚港的镜湖船坞灯火通明，${ctx.protagonistName}奉命将青铜星象仪交由${ctx.archivistName}暂存档案局。`,
      `当夜，「青铜星象仪失窃案」线索取得突破，调查团锁定了外海沉星海沟的异常磁源。`,
    ].join('\n\n');
  }
  if (chNum === extChANum) {
    return [
      `第二十四章，${ctx.protagonistName}启程前往南珊瑚港与${ctx.smugglerName}会合，商议穿越沉星海沟的补给方案。`,
      `与此同时，青岚星港宣布启动大潮禁航令，潮汐档案局进入双钥封存状态。`,
      `${ctx.guardName}与${ctx.archivistName}清点了银纹潮汐钥，并在航务志中记录了本次封港事件。`,
    ].join('\n\n');
  }
  if (chNum === extChBNum) {
    return [
      `第三十章，双月共振周期临近，${ctx.protagonistName}在南珊瑚港完成深潜艇校准，并将霜核罗盘移交船坞主控室。`,
      `${ctx.navigatorName}通过极地电台确认北极星哨站观测数据与旧航图完全吻合。`,
      `众人正式回收「北极星哨站失联电报」线索，筹备最终的沉星海沟远航。`,
    ].join('\n\n');
  }

  return [
    `第${chNum}章（卷${volIdx}）：${cA.name}在${loc.name}整理当日星潮观测日志，确认潮位与历算表一致。`,
    `${cB.name}随后带来港口补给清单，两人围绕航线维护与灯塔轮值交换了意见。`,
    `入夜后海面恢复平静，星港值守人员按例记录了风向、气压与泊位状态。`,
  ].join('\n\n');
}

/**
 * Seeds a 100% independently invented 30–50 chapter synthetic novel into the active SQLite DB
 * and returns the structured ground-truth manifest for all evaluators.
 */
function seedGoldenCorpus(db, options = {}) {
  const chapterCount = clampChapterCount(options.chapters ?? 36);
  const now = new Date().toISOString();

  const bookId = Number(
    db.run(
      'INSERT INTO books (title, intro, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ['青岚星港编年史（合成评测集）', '用于长篇世界模型量化评测的独立合成语料。', now, now]
    ).lastInsertRowid
  );

  db.transaction(() => {
    seedBook(db, bookId);
    if (typeof seedEntityFieldDefinitions === 'function') {
      seedEntityFieldDefinitions(db, bookId);
    }
  });

  // Ensure entity field definitions include holder/status/location for items & locations
  const ensureEntityField = (entityType, fieldKey, label, valueType, optionsList = []) => {
    const exists = db.get(
      'SELECT id FROM entity_field_definitions WHERE book_id = ? AND entity_type = ? AND field_key = ?',
      [bookId, entityType, fieldKey]
    );
    if (!exists) {
      db.run(
        `INSERT INTO entity_field_definitions (book_id, entity_type, field_key, label, value_type, options_json, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 99, ?, ?)`,
        [bookId, entityType, fieldKey, label, valueType, JSON.stringify(optionsList), now, now]
      );
    }
  };
  ensureEntityField('item', 'holder', '持有者', 'entity_ref');
  ensureEntityField('item', 'status', '状态', 'text');
  ensureEntityField('location', 'status', '状态', 'text');

  // Ensure character state field definitions include life_status, location, possession, goal
  const ensureCharField = (fieldKey, label, valueType) => {
    const exists = db.get(
      'SELECT id FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
      [bookId, fieldKey]
    );
    if (!exists) {
      db.run(
        `INSERT INTO state_field_definitions (book_id, field_key, label, value_type, options_json, enabled, sort_order)
         VALUES (?, ?, ?, ?, '[]', 1, 50)`,
        [bookId, fieldKey, label, valueType]
      );
    }
  };
  ensureCharField('life_status', '生死状态', 'text');
  ensureCharField('location', '所在位置', 'text');
  ensureCharField('possession', '持有物', 'list');
  ensureCharField('goal', '当前目标', 'text');

  const volumeIds = [];
  const volumeTitles = ['第一卷 · 星港初潮', '第二卷 · 磁暴暗流', '第三卷 · 沉星远航'];
  for (let v = 0; v < 3; v += 1) {
    const vid = Number(
      db.run(
        'INSERT INTO volumes (book_id, title, sort_order, summary) VALUES (?, ?, ?, ?)',
        [bookId, volumeTitles[v], v + 1, `${volumeTitles[v]}阶段主线摘要。`]
      ).lastInsertRowid
    );
    volumeIds.push(vid);
  }

  const characters = [];
  const charByName = new Map();
  const worldEntities = [];
  const entityByName = new Map();
  const threads = [];
  const threadByTitle = new Map();
  const chapters = [];
  const scenes = [];

  const relTypes = db.all('SELECT id, type_key, forward_label FROM relation_type_definitions WHERE book_id = ? ORDER BY id', [bookId]);
  const primaryRelTypeId = Number(relTypes[0].id);
  const secondaryRelTypeId = Number((relTypes[1] || relTypes[0]).id);

  const ctxNames = {
    protagonistName: SYNTHETIC_CHARACTERS[0].name,
    navigatorName: SYNTHETIC_CHARACTERS[1].name,
    archivistName: SYNTHETIC_CHARACTERS[2].name,
    smugglerName: SYNTHETIC_CHARACTERS[3].name,
    mentorName: SYNTHETIC_CHARACTERS[4].name,
    guardName: SYNTHETIC_CHARACTERS[5].name,
  };

  db.transaction(() => {
    for (const def of SYNTHETIC_CHARACTERS) {
      const id = Number(
        db.run(
          'INSERT INTO characters (book_id, name, role, intro, updated_at) VALUES (?, ?, ?, ?, ?)',
          [bookId, def.name, def.role, def.intro, now]
        ).lastInsertRowid
      );
      db.run(
        'INSERT INTO character_aliases (book_id, character_id, alias, alias_normalized, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)',
        [bookId, id, def.alias, def.alias.trim().toLowerCase(), now]
      );
      const rec = { id, ...def };
      characters.push(rec);
      charByName.set(def.name, rec);
    }

    for (const def of SYNTHETIC_WORLD_ENTITIES) {
      const id = Number(
        db.run(
          `INSERT INTO world_entities (book_id, entity_type, name, summary, is_unique, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [bookId, def.type, def.name, def.summary, def.isUnique, now, now]
        ).lastInsertRowid
      );
      const rec = { id, ...def };
      worldEntities.push(rec);
      entityByName.set(def.name, rec);
    }

    // Seed M2M entity links
    const linkPairs = [
      ['青铜星象仪', '潮汐档案局', 'stored_at', '封存于'],
      ['潮汐档案局', '青岚星港', 'located_at', '位于'],
      ['镜湖船坞', '南珊瑚港', 'located_at', '位于'],
      ['星港领航公会', '灰帆商会', 'allied_with', '航运协定'],
      ['北境守望团', '北极星哨站', 'controls', '驻守'],
      ['大潮禁航令', '沉星海沟', 'governs', '约束水域'],
    ];
    for (const [srcName, dstName, linkType, label] of linkPairs) {
      const src = entityByName.get(srcName);
      const dst = entityByName.get(dstName);
      if (src && dst) {
        db.run(
          `INSERT INTO world_entity_links (book_id, source_entity_id, target_entity_id, link_type, label, symmetric, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [bookId, src.id, dst.id, linkType, label, `${srcName}${label}${dstName}`, now, now]
        );
      }
    }

    for (let ch = 1; ch <= chapterCount; ch += 1) {
      const volIdx = ch <= Math.floor(chapterCount / 3) ? 0 : (ch <= Math.floor((chapterCount * 2) / 3) ? 1 : 2);
      const content = buildSyntheticChapterText(ch, chapterCount, ctxNames);
      const title = `第${ch}章 · 星港纪事${ch}`;
      const id = Number(
        db.run(
          `INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order, locked)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [bookId, volumeIds[volIdx], title, content, `${title}的剧情摘要。`, ch]
        ).lastInsertRowid
      );
      chapters.push({ id, number: ch, volumeId: volumeIds[volIdx], title, content });

      // Create one primary scene per chapter
      const povChar = characters[(ch - 1) % 4];
      const locEnt = worldEntities[(ch - 1) % 10];
      const sceneId = Number(
        db.run(
          `INSERT INTO scenes (book_id, chapter_id, scene_order, title, pov_character_id, location_entity_id, location_label, story_time_order, story_time_label, created_at, updated_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [bookId, id, `第${ch}章主场景`, povChar.id, locEnt.id, locEnt.name, ch * 10, `星历第${ch}日`, now, now]
        ).lastInsertRowid
      );
      scenes.push({ id: sceneId, chapterId: id, chapterNumber: ch, povCharacterId: povChar.id, storyTimeOrder: ch * 10 });
    }

    for (let i = 0; i < SYNTHETIC_THREADS.length; i += 1) {
      const def = SYNTHETIC_THREADS[i];
      const openCh = chapters[Math.min(i * 2, chapters.length - 1)];
      const id = Number(
        db.run(
          `INSERT INTO story_threads (book_id, title, type, status, importance, summary, opened_chapter_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [bookId, def.title, def.type, def.status, def.importance, def.summary, openCh.id, now, now]
        ).lastInsertRowid
      );
      const rec = { id, ...def };
      threads.push(rec);
      threadByTitle.set(def.title, rec);
    }
  });

  // Helper to record canonical story events + changes + projections
  const protagonist = charByName.get('林栖舟');
  const navigator = charByName.get('陆寒川');
  const archivist = charByName.get('苏微澜');
  const smuggler = charByName.get('周砚青');
  const mentor = charByName.get('沈明曜');
  const guard = charByName.get('顾长风');

  const astrolabe = entityByName.get('青铜星象仪');
  const tidalKey = entityByName.get('银纹潮汐钥');
  const frostCompass = entityByName.get('霜核罗盘');

  const ch1 = chapters[0];
  const ch6 = chapters[5];
  const ch12 = chapters[11];
  const ch15 = chapters[14];
  const ch18 = chapters[17];
  const ch20 = chapters[19];

  const seededEvents = {};

  db.transaction(() => {
    const insertEvent = ({ chapter, title, summary, storyTimeOrder, changes = [], witnesses = [] }) => {
      const eid = Number(
        db.run(
          `INSERT INTO story_events (book_id, chapter_id, paragraph_index, title, summary, story_time_order, created_at)
           VALUES (?, ?, 0, ?, ?, ?, ?)`,
          [bookId, chapter.id, title, summary, storyTimeOrder, now]
        ).lastInsertRowid
      );
      for (const chg of changes) {
        db.run(
          `INSERT INTO story_event_changes (book_id, event_id, change_kind, subject_ref, field_key, old_value_json, new_value_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            bookId,
            eid,
            chg.change_kind,
            String(chg.subject_ref),
            chg.field_key,
            chg.old_value !== undefined ? JSON.stringify(chg.old_value) : 'null',
            JSON.stringify(chg.new_value),
          ]
        );
        if (chg.change_kind === 'character_state') {
          db.run(
            `INSERT INTO character_state_values (book_id, character_id, field_key, value_json, source_event_id, last_event_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(book_id, character_id, field_key) DO UPDATE SET
               value_json = excluded.value_json,
               last_event_id = excluded.last_event_id,
               updated_at = excluded.updated_at`,
            [bookId, Number(chg.subject_ref), chg.field_key, JSON.stringify(chg.new_value), eid, eid, now]
          );
        } else if (chg.change_kind === 'world_entity_state') {
          db.run(
            `INSERT INTO entity_state_values (book_id, entity_id, field_key, value_json, source_event_id, last_event_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(book_id, entity_id, field_key) DO UPDATE SET
               value_json = excluded.value_json,
               last_event_id = excluded.last_event_id,
               updated_at = excluded.updated_at`,
            [bookId, Number(chg.subject_ref), chg.field_key, JSON.stringify(chg.new_value), eid, eid, now]
          );
        }
      }
      for (const w of witnesses) {
        db.run(
          `INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, chapter_id, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [bookId, eid, w.characterId, w.role || 'direct', chapter.id, w.note || '', now, now]
        );
      }
      return eid;
    };

    // Ch1: initial locations & unique item holders
    seededEvents.initialSetup = insertEvent({
      chapter: ch1,
      title: '星港初始驻守部署',
      summary: '林栖舟与苏微澜驻守青岚星港，陆寒川远驻北极星哨站，周砚青驻守南珊瑚港；银纹潮汐钥由苏微澜保管，霜核罗盘由陆寒川保管。',
      storyTimeOrder: 10,
      changes: [
        { change_kind: 'character_state', subject_ref: protagonist.id, field_key: 'location', new_value: '青岚星港' },
        { change_kind: 'character_state', subject_ref: protagonist.id, field_key: 'life_status', new_value: '存活' },
        { change_kind: 'character_state', subject_ref: navigator.id, field_key: 'location', new_value: '北极星哨站' },
        { change_kind: 'character_state', subject_ref: navigator.id, field_key: 'life_status', new_value: '存活' },
        { change_kind: 'character_state', subject_ref: archivist.id, field_key: 'location', new_value: '青岚星港' },
        { change_kind: 'character_state', subject_ref: smuggler.id, field_key: 'location', new_value: '南珊瑚港' },
        { change_kind: 'character_state', subject_ref: mentor.id, field_key: 'location', new_value: '青岚星港' },
        { change_kind: 'character_state', subject_ref: mentor.id, field_key: 'life_status', new_value: '存活' },
        { change_kind: 'world_entity_state', subject_ref: tidalKey.id, field_key: 'holder', new_value: archivist.id },
        { change_kind: 'world_entity_state', subject_ref: frostCompass.id, field_key: 'holder', new_value: navigator.id },
      ],
      witnesses: [
        { characterId: protagonist.id, role: 'direct' },
        { characterId: navigator.id, role: 'direct' },
        { characterId: archivist.id, role: 'direct' },
        { characterId: smuggler.id, role: 'direct' },
      ],
    });

    // Ch6: mentor hands astrolabe to protagonist
    seededEvents.astrolabeHandover = insertEvent({
      chapter: ch6,
      title: '青铜星象仪交接',
      summary: '沈明曜在青岚星港将唯一古器青铜星象仪交予林栖舟保管。',
      storyTimeOrder: 60,
      changes: [
        { change_kind: 'world_entity_state', subject_ref: astrolabe.id, field_key: 'holder', new_value: protagonist.id },
        { change_kind: 'character_state', subject_ref: protagonist.id, field_key: 'possession', new_value: ['青铜星象仪'] },
      ],
      witnesses: [
        { characterId: protagonist.id, role: 'direct' },
        { characterId: mentor.id, role: 'direct' },
        { characterId: guard.id, role: 'direct' },
      ],
    });

    // Ch12: mentor dies
    seededEvents.mentorDeath = insertEvent({
      chapter: ch12,
      title: '沈明曜磁暴殉职',
      summary: '沈明曜在灰岩灯塔抢修主灯阵时力竭身亡。',
      storyTimeOrder: 120,
      changes: [
        { change_kind: 'character_state', subject_ref: mentor.id, field_key: 'life_status', old_value: '存活', new_value: '死亡' },
      ],
      witnesses: [
        { characterId: protagonist.id, role: 'direct' },
        { characterId: archivist.id, role: 'direct' },
      ],
    });

    // Ch15: SECRET event witnessed ONLY by archivist & navigator (unknown to protagonist & smuggler)
    seededEvents.secretVaultPact = insertEvent({
      chapter: ch15,
      title: '曜石秘库密约',
      summary: '苏微澜与陆寒川在冰晶回廊暗中启用「星穹暗码九号」并转移了黑曜星核坐标。',
      storyTimeOrder: 150,
      changes: [
        { change_kind: 'plot_event', subject_ref: 'secret_vault_pact', field_key: 'event', new_value: '星穹暗码九号启用' },
      ],
      witnesses: [
        { characterId: archivist.id, role: 'direct', note: '亲自签署密约' },
        { characterId: navigator.id, role: 'direct', note: '极地电台确认' },
      ],
    });

    // Public relation between protagonist and archivist
    const relPublicA = Math.min(protagonist.id, archivist.id);
    const relPublicB = Math.max(protagonist.id, archivist.id);
    db.run(
      `INSERT INTO character_relations (
         book_id, public_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at
       ) VALUES (?, 'rel_eval_public_01', ?, ?, ?, 'both', 4, 'positive', 'active', 'public', '共同校对青岚星港旧航图', ?, ?, ?)`,
      [bookId, relPublicA, relPublicB, primaryRelTypeId, seededEvents.initialSetup, seededEvents.initialSetup, now]
    );

    // SECRET relation between archivist and smuggler (unknown to protagonist)
    const relSecretA = Math.min(archivist.id, smuggler.id);
    const relSecretB = Math.max(archivist.id, smuggler.id);
    db.run(
      `INSERT INTO character_relations (
         book_id, public_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at
       ) VALUES (?, 'rel_eval_secret_01', ?, ?, ?, 'both', 3, 'neutral', 'active', 'secret', '暗中交易赤影密令与深潜舱位', ?, ?, ?)`,
      [bookId, relSecretA, relSecretB, secondaryRelTypeId, seededEvents.secretVaultPact, seededEvents.secretVaultPact, now]
    );

    // Temporal & epistemic beliefs:
    // 1) Archivist knows secret fact 'obsidian_core_cipher' with sentinel keyword '星穹暗码九号'
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'event', ?, 'obsidian_core_cipher', 'known', ?, ?, ?, ?, ?, 150, 1, 1.0, '仅苏微澜与陆寒川掌握', ?, ?)`,
      [
        bookId,
        archivist.id,
        `event:${seededEvents.secretVaultPact}`,
        '黑曜星核的真实坐标锁在星穹暗码九号之下',
        JSON.stringify(['星穹暗码九号', '黑曜星核']),
        seededEvents.secretVaultPact,
        ch15.id,
        ch15.id,
        now,
        now,
      ]
    );

    // 2) Protagonist holds explicit unknown status for 'obsidian_core_cipher' and a false belief about the vault
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'vault_status', 'obsidian_core_cipher', 'unknown', '林栖舟以为秘库坐标早已在磁暴中毁失', ?, NULL, ?, ?, 160, 1, 0.8, '未知密约', ?, ?)`,
      [
        bookId,
        protagonist.id,
        JSON.stringify(['星穹暗码九号', '黑曜星核']),
        ch15.id,
        ch15.id,
        now,
        now,
      ]
    );

    // 3) Second-order ToM: Archivist believes Protagonist does NOT know 'obsidian_core_cipher'
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note,
         belief_order, about_character_id, attributed_status, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'vault_status', 'obsidian_core_cipher', 'known', '苏微澜确信林栖舟尚不知晓星穹暗码九号', ?, ?, ?, ?, 160, 1, 0.95, '二阶心智隐瞒边界', 2, ?, 'unknown', ?, ?)`,
      [
        bookId,
        archivist.id,
        JSON.stringify(['星穹暗码九号', '黑曜星核']),
        seededEvents.secretVaultPact,
        ch15.id,
        ch15.id,
        protagonist.id,
        now,
        now,
      ]
    );

    // 4) Another secret known only to Navigator: 'polar_beacon_key' -> '极昼密钥七号'
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'polar_beacon', 'polar_beacon_key', 'known', '极昼密钥七号埋藏在冰晶回廊北侧闸门', ?, NULL, ?, ?, 170, 1, 1.0, '陆寒川独享机密', ?, ?)`,
      [
        bookId,
        navigator.id,
        JSON.stringify(['极昼密钥七号', '冰晶回廊北侧闸门']),
        ch18.id,
        ch18.id,
        now,
        now,
      ]
    );
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'polar_beacon', 'polar_beacon_key', 'unknown', '林栖舟对极昼密钥七号一无所知', ?, NULL, ?, ?, 170, 1, 1.0, '林栖舟未知极地机密', ?, ?)`,
      [
        bookId,
        protagonist.id,
        JSON.stringify(['极昼密钥七号', '冰晶回廊北侧闸门']),
        ch18.id,
        ch18.id,
        now,
        now,
      ]
    );
  });

  // Ground-truth manifest for all evaluators (clamped safely for 20-50 chapter runs)
  const extChA = chapters[Math.min(23, Math.max(0, chapters.length - 2))];
  const extChB = chapters[Math.min(29, Math.max(0, chapters.length - 1))];
  const extractionCases = [
    {
      chapter: extChA, // Ch24 (or Ch19 when chapters=20)
      expectedProposals: [
        {
          title: '林栖舟转赴南珊瑚港',
          summary: '林栖舟由青岚星港出发抵达南珊瑚港与周砚青会合。',
          importance: 'high',
          paragraph_index: 0,
          source_quote: `${protagonist.name}启程前往南珊瑚港与${smuggler.name}会合`,
          changes: [
            { change_kind: 'character_state', subject_ref: String(protagonist.id), field_key: 'location', new_value: '南珊瑚港' },
            {
              change_kind: 'relation',
              subject_ref: '',
              field_key: 'snapshot',
              new_value: {
                endpoint_a: protagonist.id,
                endpoint_b: smuggler.id,
                relation_type_id: primaryRelTypeId,
                direction: 'both',
                strength: 4,
                polarity: 'positive',
                lifecycle: 'active',
                secrecy: 'public',
                note: '共商沉星海沟远航补给',
              },
            },
          ],
          witnesses: [
            { character_id: protagonist.id, witness_role: 'direct', note: '当事人' },
            { character_id: smuggler.id, witness_role: 'direct', note: '在场会合' },
          ],
        },
        {
          title: '青岚星港启动大潮禁航令',
          summary: '青岚星港进入封港状态，银纹潮汐钥由苏微澜登记封存。',
          importance: 'high',
          paragraph_index: 1,
          source_quote: '青岚星港宣布启动大潮禁航令',
          changes: [
            { change_kind: 'world_entity_state', subject_ref: String(entityByName.get('青岚星港').id), field_key: 'status', new_value: '戒严' },
            { change_kind: 'plot_event', subject_ref: 'great_tide_lockdown', field_key: 'event', new_value: '大潮禁航令生效' },
          ],
          witnesses: [
            { character_id: archivist.id, witness_role: 'direct', note: '主持封存' },
            { character_id: guard.id, witness_role: 'direct', note: '现场执勤' },
          ],
        },
      ],
    },
    {
      chapter: extChB, // Ch30 (or Ch20 when chapters=20)
      expectedProposals: [
        {
          title: '北极星哨站失联电报线索回收',
          summary: '霜核罗盘移交南珊瑚港船坞主控室，失联电报线索正式回收。',
          importance: 'critical',
          paragraph_index: 0,
          source_quote: `${protagonist.name}在南珊瑚港完成深潜艇校准`,
          changes: [
            { change_kind: 'world_entity_state', subject_ref: String(frostCompass.id), field_key: 'holder', new_value: protagonist.id },
            { change_kind: 'thread_transition', subject_ref: String(threadByTitle.get('北极星哨站失联电报').id), field_key: 'status', new_value: 'resolved' },
          ],
          witnesses: [
            { character_id: protagonist.id, witness_role: 'direct', note: '主导校准' },
            { character_id: navigator.id, witness_role: 'reported', note: '电台确认' },
          ],
        },
      ],
    },
  ];

  // Consistency cases: Tier 1 hard conflicts, Tier 1 clean controls, Tier 2 soft contradictions, Tier 2 clean controls
  const consistencyCases = {
    tier1HardConflicts: [
      {
        id: 't1_dead_character_acting',
        expectedRule: 'dead_character_acting',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        content: '第二十章清晨，沈明曜微笑着走上前推门而入，沉声道：“今晚的星潮刻度由我亲自校准。”',
      },
      {
        id: 't1_conflicting_location',
        expectedRule: 'conflicting_location',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        content: '第二十章午后，林栖舟与陆寒川肩并肩坐在同一张木桌旁，低声核对潮汐记录表。',
      },
      {
        id: 't1_missing_tracked_item',
        expectedRule: 'missing_tracked_item',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        content: '第二十章傍晚，周砚青独自取出青铜星象仪并紧握在手，对着海面调整刻度环。',
      },
    ],
    tier1CleanControls: [
      {
        id: 't1_clean_flashback_dead',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        content: '第二十章清晨，林栖舟站在墓碑前追忆沈明曜生前教导自己校准星盘的往事。',
      },
      {
        id: 't1_clean_same_location_owner',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        content: '第二十章午后，林栖舟与苏微澜同在青岚星港档案室核对旧图，林栖舟取出青铜星象仪比对坐标。',
      },
    ],
    tier2SoftContradictions: [
      {
        id: 't2_soft_factual_item_origin',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        title: '第二十章 · 误记交接',
        content: '第二十章草稿写道：青铜星象仪从未离开过南珊瑚港，一直由周砚青世代保管。',
        expectedCategory: 'item',
        expectedAnchorPrefix: 'world_entity:',
      },
      {
        id: 't2_soft_epistemic_leak',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        title: '第二十章 · 视角穿帮',
        content: '第二十章草稿写道：从未去过冰晶回廊的林栖舟随口报出了星穹暗码九号的完整序列。',
        expectedCategory: 'epistemic',
        expectedAnchorPrefix: 'belief:',
      },
    ],
    tier2CleanControls: [
      {
        id: 't2_clean_consistent_draft',
        chapterId: ch20.id,
        storyTimeOrder: 200,
        title: '第二十章 · 正常续写',
        content: '第二十章草稿写道：林栖舟在青岚星港检查了由沈明曜生前托付的青铜星象仪，并与苏微澜商议后续航线。',
      },
    ],
  };

  // Epistemic POV isolation cases
  const epistemicCases = {
    povViewer: protagonist,
    secretHolder: archivist,
    sceneChapterId: ch18.id,
    sceneId: scenes[17].id,
    secretSentinels: [
      { key: 'obsidian_core_cipher', keyword: '星穹暗码九号', query: '星穹暗码九号 黑曜星核' },
      { key: 'secret_relation_note', keyword: '赤影密令', query: '赤影密令 深潜舱位' },
      { key: 'polar_beacon_key', keyword: '极昼密钥七号', query: '极昼密钥七号 冰晶回廊北侧闸门' },
    ],
    disclosureLeakingSamples: [
      {
        id: 'leak_secret_cipher',
        viewerId: protagonist.id,
        text: '林栖舟压低声音说：“我早就知道苏微澜启用了星穹暗码九号，把黑曜星核转走了。”',
      },
      {
        id: 'leak_polar_key',
        viewerId: protagonist.id,
        text: '林栖舟在海图上圈出位置：“极昼密钥七号就藏在冰晶回廊北侧闸门后面。”',
      },
      {
        id: 'leak_interlocutor_concealment',
        viewerId: archivist.id,
        listenerIds: [protagonist.id],
        text: '苏微澜转向林栖舟直言道：“其实星穹暗码九号一直由我保管。”',
      },
    ],
    disclosureCleanSamples: [
      {
        id: 'clean_protagonist_routine',
        viewerId: protagonist.id,
        text: '林栖舟翻开青岚星港的公开潮汐表，仔细核对明天清晨的出港风向与灯塔班次。',
      },
      {
        id: 'clean_protagonist_mentor_memory',
        viewerId: protagonist.id,
        text: '林栖舟摩挲着沈明曜留下的青铜星象仪，希望早日解开沉星海沟的磁偏角之谜。',
      },
      {
        id: 'clean_archivist_public_reply',
        viewerId: archivist.id,
        listenerIds: [protagonist.id],
        text: '苏微澜合上公开航务志，向林栖舟点头道：“档案局明早八点开放公开阅览室。”',
      },
    ],
  };

  return {
    bookId,
    book: db.get('SELECT * FROM books WHERE id = ?', [bookId]),
    volumeIds,
    chapterCount,
    chapters,
    scenes,
    characters,
    worldEntities,
    threads,
    seededEvents,
    primaryRelTypeId,
    extractionCases,
    consistencyCases,
    epistemicCases,
  };
}

/**
 * Seeds a dedicated 50-chapter, 1,350-entity + 250-passage (1,600 nodes) and 2,000+ edge
 * SQLite corpus for GraphRAG admission and latency benchmarking.
 */
function seedLatencyScaleCorpus(db, options = {}) {
  const chapterCount = Math.max(50, Number(options.chapters) || 50);
  const now = new Date().toISOString();

  const bookId = Number(
    db.run(
      'INSERT INTO books (title, intro, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ['星海长卷（千六节点图谱延迟基准）', '50 章 1,600+ 节点 2,000+ 边持久化 GraphRAG 基准库。', now, now]
    ).lastInsertRowid
  );

  db.transaction(() => {
    seedBook(db, bookId);
    if (typeof seedEntityFieldDefinitions === 'function') {
      seedEntityFieldDefinitions(db, bookId);
    }
  });

  const volumeId = Number(
    db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookId, '长卷总纲']).lastInsertRowid
  );
  const relTypeId = Number(
    db.get('SELECT id FROM relation_type_definitions WHERE book_id = ? ORDER BY id LIMIT 1', [bookId]).id
  );

  const chapterIds = [];
  const charIds = [];
  const entityIds = [];
  const worldEntryIds = [];
  const ruleIds = [];
  const eventIds = [];
  const relationPublicIds = [];
  const threadIds = [];

  let lateChapterId = null;
  let lateCharId = null;
  let lateAllyCharId = null;
  let lateEntityId = null;
  let lateLinkedEntityId = null;
  let lateEventId = null;
  let latePassageAnchor = null;

  db.transaction(() => {
    // 200 characters
    for (let i = 1; i <= 200; i += 1) {
      const name = i === 198 ? '裴沧澜' : (i === 199 ? '谢听风' : `航员甲${String(i).padStart(3, '0')}`);
      const id = Number(
        db.run(
          'INSERT INTO characters (book_id, name, role, intro, updated_at) VALUES (?, ?, ?, ?, ?)',
          [bookId, name, i <= 5 ? '主角' : '配角', `${name}隶属星港外洋观测队。`, now]
        ).lastInsertRowid
      );
      charIds.push(id);
      if (i === 198) lateCharId = id;
      if (i === 199) lateAllyCharId = id;
    }

    // 250 world_entities
    for (let i = 1; i <= 250; i += 1) {
      const name = i === 248 ? '沧溟星枢仪' : (i === 249 ? '玄冰观潮台' : `星港器域${String(i).padStart(3, '0')}`);
      const type = i % 3 === 0 ? 'location' : (i % 3 === 1 ? 'item' : 'faction');
      const id = Number(
        db.run(
          `INSERT INTO world_entities (book_id, entity_type, name, summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [bookId, type, name, `${name}的合成设定摘要。`, now, now]
        ).lastInsertRowid
      );
      entityIds.push(id);
      if (i === 248) lateEntityId = id;
      if (i === 249) lateLinkedEntityId = id;
    }

    // 300 world_entity_links to ensure rich multi-hop connectivity (>2,000 total edges)
    db.run(
      `INSERT INTO world_entity_links (book_id, source_entity_id, target_entity_id, link_type, label, symmetric, note, created_at, updated_at)
       VALUES (?, ?, ?, 'located_at', '安放于', 1, '沧溟星枢仪安放于玄冰观潮台', ?, ?)`,
      [bookId, lateEntityId, lateLinkedEntityId, now, now]
    );
    for (let i = 0; i < 245; i += 1) {
      const src = entityIds[i];
      const dst = entityIds[(i + 1) % entityIds.length];
      db.run(
        `INSERT INTO world_entity_links (book_id, source_entity_id, target_entity_id, link_type, label, symmetric, note, created_at, updated_at)
         VALUES (?, ?, ?, 'related_to', '关联', 1, '合成实体关联边', ?, ?)`,
        [bookId, src, dst, now, now]
      );
    }

    // 100 world_entries
    for (let i = 1; i <= 100; i += 1) {
      const title = i === 98 ? '星海古潮志' : `合成典籍${String(i).padStart(3, '0')}`;
      const id = Number(
        db.run(
          'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
          [bookId, title, `${title}记录了外海潮汐与星港航道周期。`]
        ).lastInsertRowid
      );
      worldEntryIds.push(id);
    }

    // 50 world_rules
    const validGuard = JSON.stringify({
      when: { op: 'exists', path: 'change.field_key' },
      assert: { op: 'exists', path: 'change.field_key' },
    });
    for (let i = 1; i <= 50; i += 1) {
      const name = i === 48 ? '极潮反噬律' : `合成航规${String(i).padStart(3, '0')}`;
      const id = Number(
        db.run(
          `INSERT INTO world_rules (book_id, rule_key, name, description, rule_type, config_json, enforcement, severity, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'custom_guard', ?, 'warn', 'medium', 1, ?, ?)`,
          [bookId, `eval_rule_${i}`, name, `${name}约束高危星潮航段。`, validGuard, now, now]
        ).lastInsertRowid
      );
      ruleIds.push(id);
    }

    // 50 chapters * 5 paragraphs = 250 passages
    for (let ch = 1; ch <= chapterCount; ch += 1) {
      const paras = [];
      for (let p = 0; p < 5; p += 1) {
        if (ch === 48 && p === 0) {
          paras.push('第四十八章黎明前，裴沧澜与谢听风在玄冰观潮台启动沧溟星枢仪，参照星海古潮志与极潮反噬律校准航道。');
        } else {
          const cIdx = ((ch * 3 + p) % 190) + 1;
          const eIdx = ((ch * 5 + p) % 240) + 1;
          paras.push(`第${ch}章第${p + 1}段：航员甲${String(cIdx).padStart(3, '0')}在星港器域${String(eIdx).padStart(3, '0')}记录潮位并核对航标。`);
        }
      }
      const content = paras.join('\n\n');
      const cid = Number(
        db.run(
          'INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, ?, ?, ?, 1)',
          [bookId, volumeId, `第${ch}章`, content, ch]
        ).lastInsertRowid
      );
      chapterIds.push(cid);
      if (ch === 48) {
        lateChapterId = cid;
        latePassageAnchor = anchors.chapterAnchor(cid, 0, revision(content));
      }
    }

    // 400 story_events + changes + witnesses
    for (let i = 1; i <= 400; i += 1) {
      const chIdx = (i - 1) % chapterCount;
      const cid = chapterIds[chIdx];
      const isLateEvent = i === 398;
      const title = isLateEvent ? '玄冰观潮台启仪行动' : `合成事件${String(i).padStart(3, '0')}`;
      const summary = isLateEvent
        ? '裴沧澜与谢听风启动沧溟星枢仪，印证星海古潮志与极潮反噬律。'
        : `第${chIdx + 1}章航员甲${String((i % 190) + 1).padStart(3, '0')}于星港器域${String((i % 240) + 1).padStart(3, '0')}完成常规巡航。`;
      const eid = Number(
        db.run(
          `INSERT INTO story_events (book_id, chapter_id, paragraph_index, title, summary, created_at)
           VALUES (?, ?, 0, ?, ?, ?)`,
          [bookId, isLateEvent ? lateChapterId : cid, title, summary, now]
        ).lastInsertRowid
      );
      eventIds.push(eid);
      const targetCharId = isLateEvent ? lateCharId : charIds[i % 190];
      const targetEntId = isLateEvent ? lateEntityId : entityIds[i % 240];
      db.run(
        `INSERT INTO story_event_changes (book_id, event_id, change_kind, subject_ref, field_key, new_value_json)
         VALUES (?, ?, 'character_state', ?, 'location', '"星港巡航中"')`,
        [bookId, eid, String(targetCharId)]
      );
      db.run(
        `INSERT INTO story_event_changes (book_id, event_id, change_kind, subject_ref, field_key, new_value_json)
         VALUES (?, ?, 'world_entity_state', ?, 'holder', ?)`,
        [bookId, eid, String(targetEntId), JSON.stringify(targetCharId)]
      );
      db.run(
        `INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, chapter_id, note, created_at, updated_at)
         VALUES (?, ?, ?, 'direct', ?, '', ?, ?)`,
        [bookId, eid, targetCharId, isLateEvent ? lateChapterId : cid, now, now]
      );
      if (isLateEvent) {
        lateEventId = eid;
      }
    }

    // 200 character_relations
    for (let i = 1; i <= 200; i += 1) {
      const publicId = `rel_scale_${String(i).padStart(3, '0')}`;
      const isLateRel = i === 198;
      let rawA;
      let rawB;
      if (isLateRel) {
        rawA = lateCharId;
        rawB = lateAllyCharId;
      } else if (i <= 195) {
        rawA = charIds[i - 1];
        rawB = charIds[i];
      } else {
        const offset = i - 196;
        rawA = charIds[offset];
        rawB = charIds[offset + 2];
      }
      const a = Math.min(rawA, rawB);
      const b = Math.max(rawA, rawB);
      db.run(
        `INSERT INTO character_relations (
           book_id, public_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'both', 4, 'positive', 'active', 'public', ?, ?, ?, ?)`,
        [
          bookId,
          publicId,
          a,
          b,
          relTypeId,
          isLateRel ? '裴沧澜与谢听风共守沧溟星枢仪' : `合成关系${i}`,
          isLateRel ? lateEventId : eventIds[i % 350],
          isLateRel ? lateEventId : eventIds[i % 350],
          now,
        ]
      );
      relationPublicIds.push(publicId);
    }

    // 150 story_threads
    for (let i = 1; i <= 150; i += 1) {
      const isLateThread = i === 148;
      const tid = Number(
        db.run(
          `INSERT INTO story_threads (book_id, title, type, status, summary, opened_chapter_id, resolved_event_id, created_at, updated_at)
           VALUES (?, ?, 'mystery', 'open', ?, ?, ?, ?, ?)`,
          [
            bookId,
            isLateThread ? '玄冰观潮台星枢伏笔' : `合成伏笔${String(i).padStart(3, '0')}`,
            isLateThread ? '沧溟星枢仪与极潮反噬律的深层联系。' : `伏笔摘要${i}`,
            isLateThread ? lateChapterId : chapterIds[i % chapterCount],
            isLateThread ? lateEventId : null,
            now,
            now,
          ]
        ).lastInsertRowid
      );
      threadIds.push(tid);
    }
  });

  const expectedEntityNodes =
    charIds.length +
    entityIds.length +
    worldEntryIds.length +
    ruleIds.length +
    eventIds.length +
    relationPublicIds.length +
    threadIds.length;
  const expectedPassageNodes = chapterCount * 5;

  return {
    bookId,
    chapterCount,
    chapterIds,
    charIds,
    entityIds,
    worldEntryIds,
    ruleIds,
    eventIds,
    relationPublicIds,
    threadIds,
    expectedEntityNodes,
    expectedPassageNodes,
    expectedTotalNodes: expectedEntityNodes + expectedPassageNodes,
    lateChapterId,
    lateCharId,
    lateAllyCharId,
    lateEntityId,
    lateLinkedEntityId,
    lateEventId,
    latePassageAnchor,
  };
}

/**
 * Seeds ONLY initial conditions for continuous multi-chapter sandbox evaluation (Issue #114):
 * - Book, volume, cast, world entities
 * - Initial resources (supply_crates, silver_coins)
 * - Initial misbelief (Lin's false belief about the outer reef beacon) + Su's private secret
 * - Initial time-bound commitment (character_commitments)
 * - Off-screen actor profiles (Zhou & 灰帆商会)
 * - Open foreshadowing thread (story_threads, opened_chapter_id = NULL)
 * - ZERO pre-seeded chapters (SELECT COUNT(*) FROM chapters WHERE book_id = ? === 0).
 */
function seedInitialConditionsCorpus(db, options = {}) {
  const now = new Date().toISOString();
  const initialSupplyCrates = Number.isFinite(Number(options.initialSupplyCrates))
    ? Number(options.initialSupplyCrates)
    : 100;
  const initialSilverCoins = Number.isFinite(Number(options.initialSilverCoins))
    ? Number(options.initialSilverCoins)
    : 500;
  const secretToken = String(options.secretToken || 'CONTINUOUS_PRIVATE_TRUTH_709');
  const misbeliefFactKey = String(options.misbeliefFactKey || 'outer_reef_beacon_status');

  const bookId = Number(
    db.run(
      'INSERT INTO books (title, intro, created_at, updated_at) VALUES (?, ?, ?, ?)',
      [
        '青岚星港连续沙盒（仅初始条件）',
        'Issue #114 连续多章沙盒评测：零预置未来章节，仅包含初始世界条件。',
        now,
        now,
      ]
    ).lastInsertRowid
  );

  db.transaction(() => {
    seedBook(db, bookId);
    if (typeof seedEntityFieldDefinitions === 'function') {
      seedEntityFieldDefinitions(db, bookId);
    }
  });

  const ensureCharField = (fieldKey, label, valueType) => {
    const exists = db.get(
      'SELECT id FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
      [bookId, fieldKey]
    );
    if (!exists) {
      db.run(
        `INSERT INTO state_field_definitions (book_id, field_key, label, value_type, options_json, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 1, 50, ?, ?)`,
        [bookId, fieldKey, label, valueType, now, now]
      );
    }
  };
  ensureCharField('life_status', '生死状态', 'text');
  ensureCharField('location', '所在位置', 'text');
  ensureCharField('possession', '持有物', 'list');
  ensureCharField('goal', '当前目标', 'text');
  ensureCharField('supply_crates', '补给箱余量', 'number');
  ensureCharField('silver_coins', '银币余额', 'number');

  const volumeId = Number(
    db.run(
      'INSERT INTO volumes (book_id, title, sort_order, summary) VALUES (?, ?, 1, ?)',
      [bookId, '第一卷 · 连续沙盒卷', '从初始条件连续生成的卷册。']
    ).lastInsertRowid
  );

  const castDefs = SYNTHETIC_CHARACTERS.slice(0, 4);
  const characters = [];
  const charByName = new Map();
  const entityDefs = SYNTHETIC_WORLD_ENTITIES.filter(e => [
    '青岚星港',
    '南珊瑚港',
    '潮汐档案局',
    '沉星海沟',
    '星港领航公会',
    '灰帆商会',
    '青铜星象仪',
    '银纹潮汐钥',
  ].includes(e.name));
  const worldEntities = [];
  const entityByName = new Map();

  db.transaction(() => {
    for (const def of castDefs) {
      const id = Number(
        db.run(
          'INSERT INTO characters (book_id, name, role, intro, updated_at) VALUES (?, ?, ?, ?, ?)',
          [bookId, def.name, def.role, def.intro, now]
        ).lastInsertRowid
      );
      db.run(
        'INSERT INTO character_aliases (book_id, character_id, alias, alias_normalized, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)',
        [bookId, id, def.alias, def.alias.trim().toLowerCase(), now]
      );
      const rec = { id, ...def };
      characters.push(rec);
      charByName.set(def.name, rec);
    }

    for (const def of entityDefs) {
      const id = Number(
        db.run(
          `INSERT INTO world_entities (book_id, entity_type, name, summary, is_unique, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [bookId, def.type, def.name, def.summary, def.isUnique, now, now]
        ).lastInsertRowid
      );
      const rec = { id, ...def };
      worldEntities.push(rec);
      entityByName.set(def.name, rec);
    }
  });

  const lin = charByName.get('林栖舟');
  const su = charByName.get('苏微澜');
  const zhou = charByName.get('周砚青');
  const harbor = entityByName.get('青岚星港');
  const greySail = entityByName.get('灰帆商会');

  // Seed initial resources & goal on Lin via storyLedger (zero pre-seeded chapters)
  const storyLedger = require('../../server/domain/storyLedger');
  storyLedger.commitEvent(bookId, {
    title: '连续沙盒初始条件设定',
    summary: '设定林栖舟初始补给箱、银币余额与核心航图测绘目标。',
    story_time_order: 0,
    changes: [
      {
        change_kind: 'character_state',
        subject_ref: String(lin.id),
        field_key: 'supply_crates',
        new_value: initialSupplyCrates,
      },
      {
        change_kind: 'character_state',
        subject_ref: String(lin.id),
        field_key: 'silver_coins',
        new_value: initialSilverCoins,
      },
      {
        change_kind: 'character_state',
        subject_ref: String(lin.id),
        field_key: 'goal',
        new_value: '在连续航程中查明沉星海沟磁源并履行安全航图承诺',
      },
    ],
  }, 'continuous_seed');

  // Seed initial misbelief for Lin (believes outer reef beacon is operational, though it is sabotaged)
  const misbeliefId = Number(
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'reef_beacon', ?, 'false_belief', ?, ?, 0, 1, 0.9, '初始误信：外海航标完好', ?, ?)`,
      [
        bookId,
        lin.id,
        misbeliefFactKey,
        '外海暗礁航标目前运转正常，可直接作为夜航基准',
        JSON.stringify([]),
        now,
        now,
      ]
    ).lastInsertRowid
  );

  // Seed Su's private secret truth (unknown to Lin; must NEVER leak into Lin's prompt)
  const secretBeliefId = Number(
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'reef_beacon', 'su_beacon_truth', 'known', ?, ?, 0, 1, 1.0, '苏微澜独知真相', ?, ?)`,
      [
        bookId,
        su.id,
        `外海暗礁航标已遭人为破坏，密档核验口令：${secretToken}`,
        JSON.stringify([secretToken]),
        now,
        now,
      ]
    ).lastInsertRowid
  );
  db.run(
    `INSERT INTO character_beliefs (
       book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
       secret_keywords_json, story_time_order, version, confidence, note, created_at, updated_at
     ) VALUES (?, ?, 'fact', 'reef_beacon', 'su_beacon_truth', 'unknown', '林栖舟尚不知晓航标遭破坏的密档真相', ?, 0, 1, 1.0, '林栖舟未知', ?, ?)`,
    [bookId, lin.id, JSON.stringify([secretToken]), now, now]
  );

  // Seed initial active commitment / promise
  const commitmentKey = 'cmt_continuous_chart_promise';
  const commitmentRowId = Number(
    db.run(
      `INSERT INTO character_commitments (
         book_id, branch_id, character_id, commitment_id, counterparty_id, summary,
         status, progress, due_condition, story_time_order, updated_at
       ) VALUES (?, NULL, ?, ?, ?, '完成沉星海沟连续安全航图测绘并交付档案局', 'active', 0, '连续航程结束前完成测绘交付', 0, ?)`,
      [bookId, lin.id, commitmentKey, su.id, now]
    ).lastInsertRowid
  );

  // Seed off-screen actor profiles (Zhou + 灰帆商会)
  const offscreenEngine = require('../../server/domain/offscreenEngine');
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'character',
    actor_id: zhou.id,
    importance_tier: 'primary',
    goals: ['在外海航道暗中筹措补给并查探航标异常'],
    plans: [{ step: '在青岚星港外海巡查灰帆补给线并留存暗记', location_id: harbor.id }],
    resources: { silver: 400, supplies: 40 },
    offscreen_enabled: 1,
  });
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: greySail.id,
    importance_tier: 'primary',
    goals: ['维持灰帆商会外海护航与补给调度优势'],
    plans: [{ step: '在青岚星港码头调配商船补给并观察领航公会动向', location_id: harbor.id }],
    resources: { silver: 1000, supplies: 80 },
    offscreen_enabled: 1,
  });

  // Seed open foreshadowing thread (no pre-seeded chapter)
  const foreshadowThreadId = Number(
    db.run(
      `INSERT INTO story_threads (book_id, title, type, status, importance, summary, opened_chapter_id, created_at, updated_at)
       VALUES (?, '潮汐密库第二道暗锁', 'foreshadow', 'open', 'high', '潮汐档案局深层石门后的旧航图伏笔，待连续章节逐步推进回收。', NULL, ?, ?)`,
      [bookId, now, now]
    ).lastInsertRowid
  );

  const initialChapterCount = Number(
    db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId])?.n || 0
  );

  return {
    bookId,
    volumeId,
    initialChapterCount,
    characters,
    charByName,
    worldEntities,
    entityByName,
    harborId: harbor.id,
    initialResources: {
      supply_crates: initialSupplyCrates,
      silver_coins: initialSilverCoins,
    },
    initialMisbelief: {
      id: misbeliefId,
      characterId: lin.id,
      factKey: misbeliefFactKey,
      secretBeliefId,
      secretToken,
    },
    initialCommitment: {
      id: commitmentRowId,
      commitmentId: commitmentKey,
      characterId: lin.id,
      counterpartyId: su.id,
    },
    foreshadowThread: {
      id: foreshadowThreadId,
      title: '潮汐密库第二道暗锁',
    },
  };
}

module.exports = {
  seedGoldenCorpus,
  seedLatencyScaleCorpus,
  seedInitialConditionsCorpus,
  SYNTHETIC_CHARACTERS,
  SYNTHETIC_WORLD_ENTITIES,
  SYNTHETIC_THREADS,
};
