const { performance } = require('node:perf_hooks');
const ftsIndex = require('../../server/evidence/ftsIndex');
const graphIndex = require('../../server/evidence/graphIndex');
const graphRag = require('../../server/evidence/graphRag');
const { searchEvidence } = require('../../server/evidence/search');
const { seedLatencyScaleCorpus } = require('./corpus');

function percentile(samples, p) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(samples) {
  if (!samples.length) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const maxMs = Math.max(...samples);
  return {
    count: samples.length,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    maxMs: Number(maxMs.toFixed(2)),
  };
}

async function runGraphRagLatencyEval(db, options = {}) {
  const scaleCorpus = seedLatencyScaleCorpus(db, { chapters: options.scaleChapters || 50 });
  const { bookId } = scaleCorpus;

  graphRag.resetGraphCache();
  ftsIndex.resetFtsCache();

  // 1. Hydrate persistent SQLite graph index & FTS5 lexical index and measure entity admission rate
  const hydrateStart = performance.now();
  graphIndex.hydrateBookGraph(bookId);
  const hydrateMs = Number((performance.now() - hydrateStart).toFixed(2));

  const ftsHydrateStart = performance.now();
  ftsIndex.syncBookFts(bookId);
  const ftsHydrateMs = Number((performance.now() - ftsHydrateStart).toFixed(2));

  const totalNodes = Number(
    db.get('SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ?', [bookId]).n
  );
  const totalEdges = Number(
    db.get('SELECT COUNT(*) AS n FROM graph_edges WHERE book_id = ?', [bookId]).n
  );
  const entityNodes = Number(
    db.get(
      "SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ? AND source_type NOT IN ('chapter_final', 'chapter_draft')",
      [bookId]
    ).n
  );
  const passageNodes = Number(
    db.get(
      "SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ? AND source_type IN ('chapter_final', 'chapter_draft')",
      [bookId]
    ).n
  );
  const lateEntityPresent = Boolean(
    db.get('SELECT 1 AS ok FROM graph_nodes WHERE book_id = ? AND node_key = ?', [
      bookId,
      `world_entity:${scaleCorpus.lateEntityId}`,
    ])
  );
  const entityAdmissionRate = scaleCorpus.expectedEntityNodes > 0
    ? Math.min(1, entityNodes / scaleCorpus.expectedEntityNodes)
    : 0;

  // 2. Benchmark incremental updates (entity, story_event, chapter passages)
  const entityUpdateSamples = [];
  const eventUpdateSamples = [];
  const chapterUpdateSamples = [];
  const allIncrementalSamples = [];
  const now = new Date().toISOString();

  for (let i = 0; i < 10; i += 1) {
    const targetEntId = scaleCorpus.entityIds[i % scaleCorpus.entityIds.length];
    db.run(
      'UPDATE world_entities SET summary = ?, updated_at = ? WHERE id = ? AND book_id = ?',
      [`增量更新实体摘要#${i}`, now, targetEntId, bookId]
    );
    const t0 = performance.now();
    graphIndex.syncWorldEntity(bookId, targetEntId);
    const dt = performance.now() - t0;
    entityUpdateSamples.push(dt);
    allIncrementalSamples.push(dt);
  }

  for (let i = 0; i < 10; i += 1) {
    const targetEvId = scaleCorpus.eventIds[i % scaleCorpus.eventIds.length];
    db.run(
      'UPDATE story_events SET summary = ? WHERE id = ? AND book_id = ?',
      [`增量更新事件摘要#${i}：涉及航员甲001与星港器域001。`, targetEvId, bookId]
    );
    const t0 = performance.now();
    graphIndex.syncStoryEvent(bookId, targetEvId);
    const dt = performance.now() - t0;
    eventUpdateSamples.push(dt);
    allIncrementalSamples.push(dt);
  }

  for (let i = 0; i < 5; i += 1) {
    const targetChId = scaleCorpus.chapterIds[40 + i];
    const t0 = performance.now();
    graphIndex.syncChapterPassages(bookId, targetChId);
    const dt = performance.now() - t0;
    chapterUpdateSamples.push(dt);
    allIncrementalSamples.push(dt);
  }

  // 3. Benchmark cold & warm multi-hop expandWithGraphPpr
  const seedSets = [
    [{ anchor: `world_entity:${scaleCorpus.lateEntityId}`, sourceType: 'world_entity', sourceId: String(scaleCorpus.lateEntityId), relevance: 0.95 }],
    [{ anchor: `char:${scaleCorpus.lateCharId}:name`, sourceType: 'character', sourceId: String(scaleCorpus.lateCharId), relevance: 0.9 }],
    [{ anchor: `event:${scaleCorpus.lateEventId}`, sourceType: 'event', sourceId: String(scaleCorpus.lateEventId), relevance: 0.9 }],
    [{ anchor: `world_entity:${scaleCorpus.entityIds[12]}`, sourceType: 'world_entity', sourceId: String(scaleCorpus.entityIds[12]), relevance: 0.85 }],
    [{ anchor: `char:${scaleCorpus.charIds[25]}:name`, sourceType: 'character', sourceId: String(scaleCorpus.charIds[25]), relevance: 0.85 }],
  ];

  const coldPprSamples = [];
  let lateHopHitsFound = 0;
  for (let i = 0; i < 10; i += 1) {
    graphRag.resetGraphCache();
    const seeds = seedSets[i % seedSets.length];
    const t0 = performance.now();
    const hits = graphRag.expandWithGraphPpr(bookId, seeds, { limit: 16 });
    const dt = performance.now() - t0;
    coldPprSamples.push(dt);
    if (i === 0 && hits.some(h => h.anchor === `world_entity:${scaleCorpus.lateLinkedEntityId}` || h.anchor === scaleCorpus.latePassageAnchor)) {
      lateHopHitsFound += 1;
    }
  }

  // Warm cache
  const warmPprSamples = [];
  for (let i = 0; i < 15; i += 1) {
    const seeds = seedSets[i % seedSets.length];
    const t0 = performance.now();
    graphRag.expandWithGraphPpr(bookId, seeds, { limit: 16 });
    warmPprSamples.push(performance.now() - t0);
  }

  // 4. Benchmark full offline searchEvidence (structured + FTS5 + draft + GraphRAG PPR)
  // Sync FTS5 incremental mutations from step 2 before timing steady-state searchEvidence queries
  const ftsIncStart = performance.now();
  ftsIndex.syncBookFts(bookId);
  const ftsIncrementalSyncMs = Number((performance.now() - ftsIncStart).toFixed(2));

  const queries = [
    '沧溟星枢仪 玄冰观潮台',
    '裴沧澜 谢听风 启仪',
    '星海古潮志 极潮反噬律',
    '航员甲015 星港器域025',
    '玄冰观潮台星枢伏笔',
  ];
  const searchEvidenceSamples = [];
  for (let i = 0; i < 10; i += 1) {
    const q = queries[i % queries.length];
    const t0 = performance.now();
    await searchEvidence(
      bookId,
      q,
      { topK: 12 },
      { semantic: async () => [] }
    );
    searchEvidenceSamples.push(performance.now() - t0);
  }

  return {
    dimension: 'graphrag_latency',
    corpus: {
      chapters: scaleCorpus.chapterCount,
      expectedEntityNodes: scaleCorpus.expectedEntityNodes,
      expectedPassageNodes: scaleCorpus.expectedPassageNodes,
      persistedTotalNodes: totalNodes,
      persistedEntityNodes: entityNodes,
      persistedPassageNodes: passageNodes,
      persistedTotalEdges: totalEdges,
      lateEntityPresent,
      lateMultiHopRecallVerified: lateHopHitsFound > 0,
    },
    entityAdmissionRate: Number(entityAdmissionRate.toFixed(4)),
    hydrateMs,
    ftsHydrateMs,
    ftsIncrementalSyncMs,
    incrementalUpdate: {
      overall: summarizeLatencies(allIncrementalSamples),
      entity: summarizeLatencies(entityUpdateSamples),
      event: summarizeLatencies(eventUpdateSamples),
      chapter: summarizeLatencies(chapterUpdateSamples),
    },
    multiHopQuery: {
      coldPpr: summarizeLatencies(coldPprSamples),
      warmPpr: summarizeLatencies(warmPprSamples),
      searchEvidence: summarizeLatencies(searchEvidenceSamples),
    },
  };
}

module.exports = {
  runGraphRagLatencyEval,
  percentile,
};
