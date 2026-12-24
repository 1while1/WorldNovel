const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const DOC_FILES = [
  'docs/world-model-blueprint.md',
  'docs/world-model-gaps.md',
  'docs/architecture.md',
  'AGENTS.md',
];

const STALE_MARKERS = [
  { label: 'not yet implemented', pattern: /not yet implemented/i },
  { label: 'sql.js', pattern: /sql\.js/i },
  { label: 'event_causal_links', pattern: /\bevent_causal_links\b/i },
];

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function getLatestMigrationFilename() {
  const migrationsIndex = readRepoFile('server/migrations/index.js');
  const listMatch = migrationsIndex.match(/const\s+MIGRATION_FILES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(listMatch, 'Expected MIGRATION_FILES array in server/migrations/index.js');
  const entries = [...listMatch[1].matchAll(/['"]\.\/([^'"]+\.js)['"]/g)].map(m => m[1]);
  assert.ok(entries.length > 0, 'Expected at least one migration file in MIGRATION_FILES');
  return entries[entries.length - 1];
}

function extractAgentsCodeMapPaths(markdown) {
  const sectionMatch = markdown.match(/##\s+Code map\s*\n([\s\S]*?)(?:\n##\s+|$)/);
  assert.ok(sectionMatch, 'Expected "## Code map" section in AGENTS.md');
  const tableLines = sectionMatch[1]
    .split('\n')
    .filter(line => line.trim().startsWith('|') && !/^\|\s*-+/.test(line.trim()));
  // Skip header row ("| Area | Starting points |")
  const dataLines = tableLines.slice(1);
  assert.ok(dataLines.length > 0, 'Expected rows in AGENTS.md Code map table');

  const paths = [];
  for (const line of dataLines) {
    const cells = line.split('|').slice(1, -1);
    if (cells.length < 2) continue;
    for (const match of cells[1].matchAll(/`([^`]+)`/g)) {
      paths.push(match[1].trim());
    }
  }
  return paths;
}

test('world-model documentation rejects stale markers and references node:sqlite', () => {
  for (const relPath of DOC_FILES) {
    const content = readRepoFile(relPath);
    for (const { label, pattern } of STALE_MARKERS) {
      assert.doesNotMatch(
        content,
        pattern,
        `${relPath} must not contain stale marker "${label}"`
      );
    }
    assert.match(
      content,
      /\bnode:sqlite\b/,
      `${relPath} must reference built-in node:sqlite`
    );
  }
});

test('world-model blueprint references the latest migration from server/migrations/index.js', () => {
  const latestMigration = getLatestMigrationFilename();
  const blueprint = readRepoFile('docs/world-model-blueprint.md');
  assert.ok(
    blueprint.includes(latestMigration),
    `docs/world-model-blueprint.md must reference latest migration "${latestMigration}"`
  );
});

test('AGENTS.md code map lists only existing repository paths', () => {
  const agentsDoc = readRepoFile('AGENTS.md');
  const mappedPaths = extractAgentsCodeMapPaths(agentsDoc);
  assert.ok(mappedPaths.length > 0, 'Expected backticked paths in AGENTS.md Code map');

  for (const relPath of mappedPaths) {
    const absPath = path.join(ROOT, relPath);
    assert.ok(
      fs.existsSync(absPath),
      `AGENTS.md Code map path "${relPath}" does not exist on disk`
    );
  }
});

test('world-model blueprint and package.json stay wired to npm run eval when test/eval/ exists', () => {
  const evalDir = path.join(ROOT, 'test/eval');
  if (!fs.existsSync(evalDir)) return;

  const blueprint = readRepoFile('docs/world-model-blueprint.md');
  assert.ok(
    blueprint.includes('npm run eval'),
    'docs/world-model-blueprint.md must reference "npm run eval" when test/eval/ exists'
  );

  const pkg = JSON.parse(readRepoFile('package.json'));
  assert.ok(
    pkg.scripts && typeof pkg.scripts.eval === 'string' && pkg.scripts.eval.trim().length > 0,
    'package.json must define a non-empty "eval" script when test/eval/ exists'
  );
});
