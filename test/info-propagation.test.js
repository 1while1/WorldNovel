const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const epistemic = require('../server/domain/epistemic');
const ledger = require('../server/domain/storyLedger');
const worldEntities = require('../server/domain/worldEntities');

let tempLocation = null;
test.before(async () => {
  tempLocation = createTempLocation();
  await db.init({ filePath: tempLocation.filePath });
});

function seedScenario(title) {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const ch1 = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
      [bookId, '第一章 渡口封锁', '渡口起雾。']
    ).lastInsertRowid
  );
  const ch2 = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 2, 1)',
      [bookId, '第二章 渡口复航', '渡口仍有暗渡。']
    ).lastInsertRowid
  );

  const createChar = (name, role = '配角') => {
    const res = characters.createCharacter(bookId, {
      name,
      role,
      intro: `${name}简介`,
      personality: '谨慎',
    });
    return res.character || res;
  };

  return {
    bookId,
    ch1,
    ch2,
    charA: createChar('阿青', '主角'),
    charB: createChar('白掌柜', '商人'),
    charC: createChar('陈镖头', '镖师'),
    charD: createChar('丁隐士', '幕后'),
    charE: createChar('鄂捕头', '捕快'),
  };
}

async function withServer(fn) {
  const server = http.createServer(createApp());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test.after(() => cleanup(tempLocation));

test('Issue #74 AC1: A witnesses ferry closure, tells B truthfully, B lies to C with provenance chain', () => {
  const { bookId, ch1, charA, charB, charC } = seedScenario('信息传播-谣言链');

  const ferryEvent = ledger.commitEvent(bookId, {
    title: '白石渡口暂时封闭',
    summary: '官府因水匪封锁白石渡口三日',
    chapter_id: ch1,
    story_time_order: 1,
    origin: 'manual',
    witnesses: [{ character_id: charA.id, witness_role: 'direct', visibility: 'private' }],
    changes: [],
  }, 'author');

  const factKey = `event:${ferryEvent.event.id}`;

  // A establishes direct witness belief
  epistemic.commitBeliefViaLedger(bookId, {
    character_id: charA.id,
    subject_kind: 'event',
    subject_ref: String(ferryEvent.event.id),
    fact_key: factKey,
    status: 'known',
    belief_claim: '白石渡口因官府清剿水匪封锁三日',
    source_event_id: ferryEvent.event.id,
    effective_chapter_id: ch1,
    story_time_order: 1,
    confidence: 0.95,
  }, 'author');

  // High trust B -> A and C -> B so both adopt
  relations.setDirectionalTrust(bookId, charB.id, charA.id, 0.9);
  relations.setDirectionalTrust(bookId, charC.id, charB.id, 0.85);

  // A truthfully tells B
  const hop1 = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'event',
    subject_ref: String(ferryEvent.event.id),
    speaker_character_id: charA.id,
    listener_character_id: charB.id,
    source_type: 'direct_witness',
    speaker_believed_content: '白石渡口因官府清剿水匪封锁三日',
    stated_content: '白石渡口因官府清剿水匪封锁三日',
    distortion_type: 'none',
    chapter_id: ch1,
    story_time_order: 2,
    world_day: 1,
    source_event_id: ferryEvent.event.id,
  });

  assert.equal(hop1.transmission.distortion_type, 'truthful');
  assert.equal(hop1.transmission.adopted, 1);
  assert.equal(hop1.belief.status, 'known');

  // B lies to C for profit, preserving speaker_believed_content != stated_content
  const hop2 = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'event',
    subject_ref: String(ferryEvent.event.id),
    speaker_character_id: charB.id,
    listener_character_id: charC.id,
    source_type: 'hearsay',
    source_transmission_id: hop1.transmission.id,
    speaker_believed_content: '白石渡口因官府清剿水匪封锁三日',
    stated_content: '白石渡口彻底坍塌，今年都不会再通船了，快把货低价卖给我',
    distortion_type: 'lie',
    deception_motive: '压低陈镖头手中盐货收购价牟利',
    chapter_id: ch1,
    story_time_order: 3,
    world_day: 2,
    source_event_id: ferryEvent.event.id,
  });

  assert.equal(hop2.transmission.distortion_type, 'lie');
  assert.equal(hop2.transmission.deception_motive, '压低陈镖头手中盐货收购价牟利');
  assert.notEqual(hop2.transmission.speaker_believed_content, hop2.transmission.stated_content);
  assert.equal(hop2.transmission.source_transmission_id, hop1.transmission.id);
  assert.equal(hop2.transmission.adopted, 1);
  assert.equal(hop2.belief.status, 'false_belief');
  assert.equal(hop2.belief.belief_claim, hop2.transmission.stated_content);

  // Verify provenance chain C <- B <- A
  const chain = epistemic.getTransmissionChain(bookId, hop2.transmission.id);
  assert.equal(chain.hop_count, 2);
  assert.equal(chain.origin_transmission_id, hop1.transmission.id);
  assert.equal(chain.has_distortion, true);
  assert.deepEqual(
    chain.chain.map(item => [item.speaker_id, item.listener_id, item.distortion_type]),
    [
      [charA.id, charB.id, 'truthful'],
      [charB.id, charC.id, 'lie'],
    ]
  );
});

test('Issue #74 AC2: Asymmetric directional trust gates adoption and same-anchor belief correction preserves append-only history', () => {
  const { bookId, ch1, charB, charC, charE } = seedScenario('信息传播-双向信任与纠偏');

  // Asymmetric trust: C trusts B (0.85) while B distrusts C (0.2); E distrusts B (0.15)
  relations.setDirectionalTrust(bookId, charC.id, charB.id, 0.85);
  relations.setDirectionalTrust(bookId, charB.id, charC.id, 0.2);
  relations.setDirectionalTrust(bookId, charE.id, charB.id, 0.15);

  const trustCB = relations.getDirectionalTrust(bookId, charC.id, charB.id);
  const trustBC = relations.getDirectionalTrust(bookId, charB.id, charC.id);
  const trustEB = relations.getDirectionalTrust(bookId, charE.id, charB.id);
  assert.equal(trustCB.trust_score, 0.85);
  assert.equal(trustBC.trust_score, 0.2);
  assert.equal(trustEB.trust_score, 0.15);

  const factKey = 'fact:ferry_collapsed';

  // High-trust C adopts B's lie
  const toC = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'fact',
    subject_ref: 'ferry_collapsed',
    speaker_character_id: charB.id,
    listener_character_id: charC.id,
    source_type: 'hearsay',
    speaker_believed_content: '渡口只封三日',
    stated_content: '渡口永久封航',
    distortion_type: 'lie',
    deception_motive: '囤积居奇',
    chapter_id: ch1,
    story_time_order: 1,
    world_day: 1,
  });
  assert.equal(toC.transmission.adopted, 1);
  assert.equal(toC.transmission.trust_score_used, 0.85);
  assert.equal(toC.belief.status, 'false_belief');
  assert.equal(toC.belief.is_current, 1);
  assert.equal(toC.belief.belief_version, 1);

  // Low-trust E rejects the same lie from B
  const toE = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'fact',
    subject_ref: 'ferry_collapsed',
    speaker_character_id: charB.id,
    listener_character_id: charE.id,
    source_type: 'hearsay',
    speaker_believed_content: '渡口只封三日',
    stated_content: '渡口永久封航',
    distortion_type: 'lie',
    deception_motive: '囤积居奇',
    chapter_id: ch1,
    story_time_order: 1,
    world_day: 1,
  });
  assert.equal(toE.transmission.adopted, 0);
  assert.equal(toE.transmission.trust_score_used, 0.15);
  assert.match(toE.transmission.adoption_reason, /拒绝采信|信任度|distrust|suspect/i);
  assert.equal(toE.belief, null);

  // C later directly witnesses another ferry operating in the SAME chapter & story_time_order
  const evidenceEvent = ledger.commitEvent(bookId, {
    title: '陈镖头亲眼看见夜航渡船靠岸',
    summary: '白石渡口南岸仍有官船正常通航',
    chapter_id: ch1,
    story_time_order: 1,
    origin: 'manual',
    witnesses: [{ character_id: charC.id, witness_role: 'direct', visibility: 'public' }],
    changes: [],
  }, 'author');

  const correction = epistemic.correctBelief(bookId, {
    character_id: charC.id,
    fact_key: factKey,
    new_status: 'known',
    new_claim: '渡口并未坍塌，南岸夜航渡船仍在运营',
    contradicting_evidence_id: evidenceEvent.event.id,
    chapter_id: ch1,
    story_time_order: 1,
    confidence: 0.96,
    revision_reason: 'direct_counter_evidence',
  });

  assert.equal(correction.previous_belief.is_current, 0);
  assert.equal(correction.previous_belief.superseded_by, correction.current_belief.id);
  assert.equal(correction.current_belief.is_current, 1);
  assert.equal(correction.current_belief.belief_version, 2);
  assert.equal(correction.current_belief.status, 'known');
  assert.equal(correction.current_belief.contradicting_evidence_id, evidenceEvent.event.id);

  const history = epistemic.getBeliefHistory(bookId, {
    character_id: charC.id,
    fact_key: factKey,
  });
  assert.equal(history.length, 2);
  assert.equal(history[0].belief_version, 1);
  assert.equal(history[0].is_current, 0);
  assert.equal(history[0].superseded_by, history[1].id);
  assert.equal(history[1].belief_version, 2);
  assert.equal(history[1].is_current, 1);
  assert.equal(history[1].contradicting_evidence_id, evidenceEvent.event.id);
});

test('Issue #74 AC3: Uninformed character isolation, salience decay preserves canon, ablation comparison & REST routes', async () => {
  const { bookId, ch1, charA, charB, charC, charD } = seedScenario('信息传播-遗忘与消融');

  // Create objective entity state that must NOT be mutated by salience decay
  const port = worldEntities.createEntity(bookId, {
    entity_type: 'location',
    name: '白石渡口',
    summary: '南北水运咽喉',
  });
  worldEntities.createEntityField(bookId, {
    entity_type: 'location',
    field_key: 'ferry_status',
    label: '渡口状态',
    value_type: 'text',
  });
  ledger.commitEvent(bookId, {
    title: '白石渡口暂时封闭状态',
    summary: '客观记录渡口状态',
    chapter_id: ch1,
    story_time_order: 1,
    origin: 'manual',
    changes: [{
      change_kind: 'world_entity_state',
      subject_ref: String(port.id),
      field_key: 'ferry_status',
      new_value: 'closed_temporarily',
    }],
  }, 'author');

  const factKey = 'fact:port_tax_hike';
  relations.setDirectionalTrust(bookId, charB.id, charA.id, 0.8);
  relations.setDirectionalTrust(bookId, charC.id, charB.id, 0.8);

  const t1 = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'fact',
    subject_ref: 'port_tax_hike',
    speaker_character_id: charA.id,
    listener_character_id: charB.id,
    source_type: 'direct_witness',
    speaker_believed_content: '码头关税上调两成',
    stated_content: '码头关税上调两成',
    distortion_type: 'none',
    chapter_id: ch1,
    story_time_order: 1,
    world_day: 1,
  });
  const t2 = epistemic.recordTransmission(bookId, {
    fact_key: factKey,
    subject_kind: 'fact',
    subject_ref: 'port_tax_hike',
    speaker_character_id: charB.id,
    listener_character_id: charC.id,
    source_type: 'hearsay',
    source_transmission_id: t1.transmission.id,
    speaker_believed_content: '码头关税上调两成',
    stated_content: '码头关税翻倍',
    distortion_type: 'exaggeration',
    chapter_id: ch1,
    story_time_order: 2,
    world_day: 1,
  });

  // Character D was never told -> zero beliefs
  const dBeliefs = epistemic.listBeliefs(bookId, { character_id: charD.id, fact_key: factKey });
  assert.equal(dBeliefs.length, 0);

  // Decay salience after 30 days
  const beforeEvents = db.get('SELECT COUNT(*) AS cnt FROM story_events WHERE book_id = ?', [bookId]).cnt;
  const beforeState = db.get(
    'SELECT value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ? AND field_key = ?',
    [bookId, port.id, 'ferry_status']
  );

  const decayed = epistemic.decayBeliefSalience(bookId, {
    current_day: 31,
    elapsed_days: 30,
    persist: true,
  });
  assert.ok(decayed.updated_count >= 2);
  for (const item of decayed.beliefs) {
    assert.ok(item.effective_salience < 0.3, `expected decayed salience < 0.3, got ${item.effective_salience}`);
  }

  // Objective canon must remain untouched
  const afterEvents = db.get('SELECT COUNT(*) AS cnt FROM story_events WHERE book_id = ?', [bookId]).cnt;
  const afterState = db.get(
    'SELECT value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ? AND field_key = ?',
    [bookId, port.id, 'ferry_status']
  );
  assert.equal(afterEvents, beforeEvents);
  assert.equal(afterState.value_json, beforeState.value_json);

  // Viewer epistemic state filters low-salience memories from active recall when minSalience is specified
  const filteredViewer = epistemic.getViewerEpistemicState(bookId, charB.id, { minSalience: 0.5 });
  assert.equal(filteredViewer.knownBeliefs.filter(b => b.fact_key === factKey).length, 0);

  // Ablation comparison removing B->C retelling shows C's belief diverges
  const ablation = epistemic.compareTransmissionAblation(bookId, {
    fact_key: factKey,
    remove_transmission_ids: [t2.transmission.id],
  });
  assert.ok(ablation.diffs.some(d => d.character_id === charC.id));

  // Verify REST endpoints via HTTP
  await withServer(async baseUrl => {
    const putTrust = await fetch(`${baseUrl}/api/books/${bookId}/relations/trust`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from_character_id: charD.id,
        to_character_id: charA.id,
        trust_score: 0.72,
      }),
    });
    assert.equal(putTrust.status, 200);
    const trustData = await putTrust.json();
    assert.equal(trustData.trust_score, 0.72);

    const getTrust = await fetch(
      `${baseUrl}/api/books/${bookId}/relations/trust?from_character_id=${charD.id}&to_character_id=${charA.id}`
    );
    assert.equal(getTrust.status, 200);
    assert.equal((await getTrust.json()).trust_score, 0.72);

    const chainRes = await fetch(`${baseUrl}/api/books/${bookId}/epistemic/transmissions/${t2.transmission.id}/chain`);
    assert.equal(chainRes.status, 200);
    const chainJson = await chainRes.json();
    assert.equal(chainJson.hop_count, 2);

    const ablationRes = await fetch(`${baseUrl}/api/books/${bookId}/epistemic/transmissions/ablation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fact_key: factKey,
        remove_transmission_ids: [t2.transmission.id],
      }),
    });
    assert.equal(ablationRes.status, 200);
    const ablationJson = await ablationRes.json();
    assert.ok(ablationJson.diffs.some(d => d.character_id === charC.id));
  });
});
