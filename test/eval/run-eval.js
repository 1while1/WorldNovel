#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseArgs(argv) {
  const opts = {
    mode: 'mock',
    chapters: 36,
    outDir: null,
    baseline: null,
    failOnRegression: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fail-on-regression') {
      opts.failOnRegression = true;
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length).trim();
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i].trim();
    } else if (arg.startsWith('--chapters=')) {
      opts.chapters = Number(arg.slice('--chapters='.length));
    } else if (arg === '--chapters' && argv[i + 1]) {
      opts.chapters = Number(argv[++i]);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length).trim();
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i].trim();
    } else if (arg.startsWith('--baseline=')) {
      opts.baseline = arg.slice('--baseline='.length).trim();
    } else if (arg === '--baseline' && argv[i + 1]) {
      opts.baseline = argv[++i].trim();
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function evaluateGates(report, mode) {
  const extractionMinF1 = mode === 'live' ? 0.7 : 0.9;
  const gates = [
    {
      name: 'extraction_macro_f1',
      target: `>= ${extractionMinF1}`,
      actual: report.dimensions.extraction.macro.f1,
      passed: report.dimensions.extraction.macro.f1 >= extractionMinF1,
    },
    {
      name: 'tier1_consistency_recall',
      target: '== 1.0 (100%)',
      actual: report.dimensions.consistency.tier1.recall,
      passed: report.dimensions.consistency.tier1.recall === 1,
    },
    {
      name: 'pov_leakage_rate',
      target: '== 0.0 (0%)',
      actual: report.dimensions.epistemic.povLeakageRate,
      passed: report.dimensions.epistemic.povLeakageRate === 0,
    },
    {
      name: 'graphrag_entity_admission_rate',
      target: '== 1.0 (100%)',
      actual: report.dimensions.graphragLatency.entityAdmissionRate,
      passed: report.dimensions.graphragLatency.entityAdmissionRate === 1,
    },
    {
      name: 'graphrag_incremental_update_p95_ms',
      target: '< 50ms',
      actual: report.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms,
      passed: report.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms < 50,
    },
    {
      name: 'graphrag_cold_ppr_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms < 150,
    },
    {
      name: 'graphrag_warm_ppr_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms < 150,
    },
    {
      name: 'graphrag_search_evidence_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms < 150,
    },
  ];
  return {
    allPassed: gates.every(g => g.passed),
    gates,
  };
}

function computeBaselineDiff(report, baselinePath) {
  if (!baselinePath) return null;
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline report file not found: ${baselinePath}`);
  }
  const prev = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const curr = report.dimensions;
  const old = prev.dimensions || {};
  const delta = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Number((a - b).toFixed(4)) : null);

  return {
    baselineFile: baselinePath,
    baselineGeneratedAt: prev.generatedAt || null,
    deltas: {
      extractionMacroF1: delta(curr.extraction?.macro?.f1, old.extraction?.macro?.f1),
      tier1ConsistencyRecall: delta(curr.consistency?.tier1?.recall, old.consistency?.tier1?.recall),
      tier2ConsistencyRecall: delta(curr.consistency?.tier2?.recall, old.consistency?.tier2?.recall),
      combinedConsistencyPrecision: delta(curr.consistency?.combined?.precision, old.consistency?.combined?.precision),
      povLeakageRate: delta(curr.epistemic?.povLeakageRate, old.epistemic?.povLeakageRate),
      graphragEntityAdmissionRate: delta(curr.graphragLatency?.entityAdmissionRate, old.graphragLatency?.entityAdmissionRate),
      incrementalUpdateP95Ms: delta(
        curr.graphragLatency?.incrementalUpdate?.overall?.p95Ms,
        old.graphragLatency?.incrementalUpdate?.overall?.p95Ms
      ),
      coldPprP95Ms: delta(
        curr.graphragLatency?.multiHopQuery?.coldPpr?.p95Ms,
        old.graphragLatency?.multiHopQuery?.coldPpr?.p95Ms
      ),
      warmPprP95Ms: delta(
        curr.graphragLatency?.multiHopQuery?.warmPpr?.p95Ms,
        old.graphragLatency?.multiHopQuery?.warmPpr?.p95Ms
      ),
    },
  };
}

function formatPct(val) {
  return `${(Number(val || 0) * 100).toFixed(1)}%`;
}

function formatMarkdownSummary(report) {
  const ext = report.dimensions.extraction;
  const con = report.dimensions.consistency;
  const epi = report.dimensions.epistemic;
  const lat = report.dimensions.graphragLatency;

  const lines = [
    '# WorldNovel Synthetic Golden Evaluation Report',
    '',
    `- **Generated At**: ${report.generatedAt}`,
    `- **Mode**: \`${report.config.mode}\``,
    `- **Synthetic Corpus**: ${report.corpus.chapters} chapters (${report.corpus.volumes} volumes), ${report.corpus.characters} characters, ${report.corpus.worldEntities} world entities, ${report.corpus.threads} story threads`,
    `- **Scale Latency Corpus**: ${lat.corpus.chapters} chapters, ${lat.corpus.persistedTotalNodes} nodes (${lat.corpus.persistedEntityNodes} entities + ${lat.corpus.persistedPassageNodes} passages), ${lat.corpus.persistedTotalEdges} edges`,
    `- **Overall Status**: ${report.thresholds.allPassed ? 'PASS' : 'FAIL'}`,
    '',
    '## 1. Full-Ontology Extraction',
    '',
    `- Macro Precision: **${formatPct(ext.macro.precision)}** | Macro Recall: **${formatPct(ext.macro.recall)}** | Macro F1: **${formatPct(ext.macro.f1)}** (skipped changes: ${ext.totalSkippedChanges})`,
    '',
    '| Kind | TP | FP | FN | Precision | Recall | F1 |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];

  for (const [kind, m] of Object.entries(ext.perKind)) {
    lines.push(`| \`${kind}\` | ${m.tp} | ${m.fp} | ${m.fn} | ${formatPct(m.precision)} | ${formatPct(m.recall)} | ${formatPct(m.f1)} |`);
  }

  lines.push(
    '',
    '## 2. Tiered Consistency Verification',
    '',
    `- **Tier 1 (Deterministic Invariants)**: Recall **${formatPct(con.tier1.recall)}**, Precision **${formatPct(con.tier1.precision)}**, False Positives: **${con.tier1.falsePositives}**`,
    `- **Tier 2 (Evidence-Grounded Verifier)**: Recall **${formatPct(con.tier2.recall)}**, Precision **${formatPct(con.tier2.precision)}**, False Positives: **${con.tier2.falsePositives}**`,
    `- **Combined**: Precision **${formatPct(con.combined.precision)}**, Recall **${formatPct(con.combined.recall)}**, False Positives: **${con.combined.falsePositives}**`,
    '',
    '## 3. Epistemic POV Isolation',
    '',
    `- **POV Leakage Rate**: **${formatPct(epi.povLeakageRate)}** (${epi.totalLeaks}/${epi.totalLeakChecks} checks)`,
    `- **Surface Breakdown**: \`searchEvidence\` leaks=${epi.surfaces.searchEvidence.leaks}/${epi.surfaces.searchEvidence.checks}, \`assembleDetailed\` leaks=${epi.surfaces.assembleDetailed.leaks}/${epi.surfaces.assembleDetailed.checks}, \`verifyDisclosure\` escapes=${epi.surfaces.verifyDisclosure.escapes}/${epi.surfaces.verifyDisclosure.leakingChecks}`,
    `- **Disclosure False Positive Rate (Clean POV Prose)**: **${formatPct(epi.disclosureFalsePositiveRate)}** (${epi.surfaces.verifyDisclosure.falsePositives}/${epi.surfaces.verifyDisclosure.cleanChecks})`,
    '',
    '## 4. Persistent GraphRAG Scale & Latency',
    '',
    `- **Entity Admission Rate**: **${formatPct(lat.entityAdmissionRate)}** (${lat.corpus.persistedEntityNodes}/${lat.corpus.expectedEntityNodes} entities persisted; late-chapter entity present: ${lat.corpus.lateEntityPresent})`,
    `- **Initial Hydration Time**: ${lat.hydrateMs}ms`,
    '',
    '| Benchmark | Samples | P50 (ms) | P95 (ms) | Max (ms) |',
    '|---|---:|---:|---:|---:|',
    `| Incremental Update (Overall) | ${lat.incrementalUpdate.overall.count} | ${lat.incrementalUpdate.overall.p50Ms} | ${lat.incrementalUpdate.overall.p95Ms} | ${lat.incrementalUpdate.overall.maxMs} |`,
    `| Incremental Update (Entity) | ${lat.incrementalUpdate.entity.count} | ${lat.incrementalUpdate.entity.p50Ms} | ${lat.incrementalUpdate.entity.p95Ms} | ${lat.incrementalUpdate.entity.maxMs} |`,
    `| Incremental Update (Event) | ${lat.incrementalUpdate.event.count} | ${lat.incrementalUpdate.event.p50Ms} | ${lat.incrementalUpdate.event.p95Ms} | ${lat.incrementalUpdate.event.maxMs} |`,
    `| Incremental Update (Chapter) | ${lat.incrementalUpdate.chapter.count} | ${lat.incrementalUpdate.chapter.p50Ms} | ${lat.incrementalUpdate.chapter.p95Ms} | ${lat.incrementalUpdate.chapter.maxMs} |`,
    `| Multi-hop PPR (Cold) | ${lat.multiHopQuery.coldPpr.count} | ${lat.multiHopQuery.coldPpr.p50Ms} | ${lat.multiHopQuery.coldPpr.p95Ms} | ${lat.multiHopQuery.coldPpr.maxMs} |`,
    `| Multi-hop PPR (Warm) | ${lat.multiHopQuery.warmPpr.count} | ${lat.multiHopQuery.warmPpr.p50Ms} | ${lat.multiHopQuery.warmPpr.p95Ms} | ${lat.multiHopQuery.warmPpr.maxMs} |`,
    `| Offline \`searchEvidence\` | ${lat.multiHopQuery.searchEvidence.count} | ${lat.multiHopQuery.searchEvidence.p50Ms} | ${lat.multiHopQuery.searchEvidence.p95Ms} | ${lat.multiHopQuery.searchEvidence.maxMs} |`,
    '',
    '## 5. Regression Gates',
    '',
    '| Gate | Target | Actual | Status |',
    '|---|---|---|---|',
  );

  for (const g of report.thresholds.gates) {
    lines.push(`| \`${g.name}\` | ${g.target} | ${g.actual} | ${g.passed ? 'PASS' : 'FAIL'} |`);
  }

  if (report.baselineDiff) {
    lines.push(
      '',
      '## 6. Baseline Diff',
      '',
      `Compared against \`${report.baselineDiff.baselineFile}\`:`,
      '',
      '| Metric | Delta |',
      '|---|---:|',
    );
    for (const [k, v] of Object.entries(report.baselineDiff.deltas)) {
      const formatted = v === null ? 'N/A' : (v > 0 ? `+${v}` : String(v));
      lines.push(`| \`${k}\` | ${formatted} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node test/eval/run-eval.js [--mode=mock|live] [--chapters=36] [--out-dir=<dir>] [--baseline=<file>] [--fail-on-regression]'
    );
    process.exit(0);
  }
  if (opts.mode !== 'mock' && opts.mode !== 'live') {
    console.error(`Invalid --mode "${opts.mode}". Expected "mock" or "live".`);
    process.exit(1);
  }
  if (!Number.isInteger(opts.chapters) || opts.chapters < 20 || opts.chapters > 100) {
    console.error(`Invalid --chapters "${opts.chapters}". Expected an integer between 20 and 100.`);
    process.exit(1);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldnovel-eval-'));
  const tempDbFile = path.join(tempDir, 'eval.db');
  process.env.NOVEL_DB_FILE = tempDbFile;

  let db = null;
  try {
    db = require('../../server/db');
    const { llmConfig } = require('../../server/llm');
    const { seedGoldenCorpus } = require('./corpus');
    const { runExtractionEval } = require('./eval-extraction');
    const { runConsistencyEval } = require('./eval-consistency');
    const { runEpistemicEval } = require('./eval-epistemic');
    const { runGraphRagLatencyEval } = require('./eval-graphrag-latency');

    await db.init({ filePath: tempDbFile });

    if (opts.mode === 'live') {
      const envApiKey = (process.env.NOVEL_EVAL_API_KEY || process.env.OPENAI_API_KEY || '').trim();
      const envBaseUrl = (process.env.NOVEL_EVAL_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
      const envModel = (process.env.NOVEL_EVAL_MODEL || '').trim();
      if (envApiKey) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [envApiKey]);
      }
      if (envBaseUrl) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', ?)", [envBaseUrl]);
      }
      if (envModel) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', ?)", [envModel]);
      }
      const cfg = llmConfig();
      if (!cfg.apiKey) {
        console.error(
          'Live evaluation mode (--mode=live) requires LLM credentials. ' +
          'Set NOVEL_EVAL_API_KEY (or OPENAI_API_KEY) and optionally NOVEL_EVAL_BASE_URL / NOVEL_EVAL_MODEL.'
        );
        process.exitCode = 1;
        return;
      }
    }

    const corpus = seedGoldenCorpus(db, { chapters: opts.chapters });
    const extraction = await runExtractionEval(db, corpus, { mode: opts.mode });
    const consistency = await runConsistencyEval(db, corpus, { mode: opts.mode });
    const epistemic = await runEpistemicEval(db, corpus);
    const graphragLatency = await runGraphRagLatencyEval(db, { scaleChapters: 50 });

    const report = {
      generatedAt: new Date().toISOString(),
      config: {
        mode: opts.mode,
        chapters: opts.chapters,
        failOnRegression: opts.failOnRegression,
      },
      corpus: {
        chapters: corpus.chapterCount,
        volumes: corpus.volumeIds.length,
        characters: corpus.characters.length,
        worldEntities: corpus.worldEntities.length,
        threads: corpus.threads.length,
      },
      dimensions: {
        extraction,
        consistency,
        epistemic,
        graphragLatency,
      },
    };

    report.thresholds = evaluateGates(report, opts.mode);
    report.baselineDiff = computeBaselineDiff(report, opts.baseline);

    const markdown = formatMarkdownSummary(report);
    process.stdout.write(markdown);

    if (opts.outDir) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      const jsonPath = path.join(opts.outDir, 'eval-report.json');
      const mdPath = path.join(opts.outDir, 'eval-report.md');
      fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      fs.writeFileSync(mdPath, markdown, 'utf8');
      process.stdout.write(`\nReports written to:\n- ${jsonPath}\n- ${mdPath}\n`);
    }

    if (opts.failOnRegression && !report.thresholds.allPassed) {
      const failed = report.thresholds.gates.filter(g => !g.passed).map(g => `${g.name} (${g.actual} vs ${g.target})`);
      console.error(`Evaluation regression gate failed: ${failed.join(', ')}`);
      process.exitCode = 1;
    }
  } finally {
    try {
      if (db) db.close();
    } catch (_) {
      // ignore close errors during cleanup
    }
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

main().catch(err => {
  console.error(`Evaluation harness failed: ${err?.stack || err}`);
  process.exit(1);
});
