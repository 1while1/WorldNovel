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

const REQUIRED_WIKI_FILES = [
  'docs/wiki/README.md',
  'docs/wiki/01-architecture-and-dataflow.md',
  'docs/wiki/02-frontend-workbench.md',
  'docs/wiki/03-world-model-engine.md',
  'docs/wiki/04-epistemic-and-tom.md',
  'docs/wiki/05-multi-agent-simulation.md',
  'docs/wiki/06-retrieval-and-context.md',
  'docs/wiki/07-extraction-and-backup.md',
  'docs/wiki/08-eval-acceptance-and-ci.md',
  'docs/wiki/index.html',
];

const TOP_LEVEL_WIKI_LINKED_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'docs/architecture.md',
  'AGENTS.md',
  'docs/world-model-blueprint.md',
];

const REPO_PATH_PREFIXES = ['server/', 'frontend/', 'docs/', 'test/', 'tools/', '.github/'];

function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  for (const match of markdown.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      /^https?:\/\//i.test(rawTarget) ||
      rawTarget.startsWith('mailto:')
    ) {
      continue;
    }
    const targetPath = rawTarget.split('#')[0].split('?')[0];
    if (targetPath) links.push({ rawTarget, targetPath });
  }
  return links;
}

test('docs/wiki/ contains all required wiki pages and offline HTML viewer', () => {
  for (const relPath of REQUIRED_WIKI_FILES) {
    assert.ok(
      fs.existsSync(path.join(ROOT, relPath)),
      `Required wiki file "${relPath}" is missing`
    );
  }
});

test('docs/wiki/*.md relative Markdown links and referenced repo paths resolve to existing files', () => {
  const wikiDir = path.join(ROOT, 'docs/wiki');
  const wikiMdFiles = fs
    .readdirSync(wikiDir)
    .filter(name => name.endsWith('.md'))
    .sort();
  assert.ok(wikiMdFiles.length >= 9, 'Expected at least 9 markdown files in docs/wiki/');

  for (const filename of wikiMdFiles) {
    const relFile = path.posix.join('docs/wiki', filename);
    const content = readRepoFile(relFile);

    for (const { rawTarget, targetPath } of extractRelativeMarkdownLinks(content)) {
      const resolved = path.resolve(wikiDir, targetPath);
      assert.ok(
        fs.existsSync(resolved),
        `${relFile} contains broken relative link "${rawTarget}" (resolved: ${resolved})`
      );
    }

    for (const match of content.matchAll(/`([^`\n]+)`/g)) {
      const candidate = match[1].trim();
      if (!REPO_PATH_PREFIXES.some(prefix => candidate.startsWith(prefix))) continue;
      if (/[*<>\s,;:()]/.test(candidate)) continue;
      const cleaned = candidate.replace(/\/$/, '');
      assert.ok(
        fs.existsSync(path.join(ROOT, cleaned)),
        `${relFile} references non-existent repository path "${candidate}"`
      );
    }
  }
});

test('top-level docs link to docs/wiki/ cleanly and contain no stale sql.js references', () => {
  for (const relFile of TOP_LEVEL_WIKI_LINKED_DOCS) {
    const content = readRepoFile(relFile);
    assert.doesNotMatch(
      content,
      /sql\.js/i,
      `${relFile} must not reference stale sql.js persistence`
    );
    assert.match(content, /\bnode:sqlite\b/, `${relFile} must reference built-in node:sqlite`);
    assert.match(
      content,
      /(?:docs\/)?wiki\/README\.md/,
      `${relFile} must link to the Technical Wiki (docs/wiki/README.md)`
    );
    assert.match(
      content,
      /(?:docs\/)?wiki\/index\.html/,
      `${relFile} must link to the offline interactive viewer (docs/wiki/index.html)`
    );

    const fileDir = path.dirname(path.join(ROOT, relFile));
    for (const { rawTarget, targetPath } of extractRelativeMarkdownLinks(content)) {
      const resolved = path.resolve(fileDir, targetPath);
      assert.ok(
        fs.existsSync(resolved),
        `${relFile} contains broken relative link "${rawTarget}" (resolved: ${resolved})`
      );
    }
  }
});

test('every numbered migration and every Express route module is documented in docs/wiki/ and docs/wiki/index.html', () => {
  const wikiDir = path.join(ROOT, 'docs/wiki');
  const wikiMdCombined = fs
    .readdirSync(wikiDir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(name => readRepoFile(path.posix.join('docs/wiki', name)))
    .join('\n');
  const wikiHtml = readRepoFile('docs/wiki/index.html');
  const archDoc = readRepoFile('docs/architecture.md');

  const migrations = fs
    .readdirSync(path.join(ROOT, 'server/migrations'))
    .filter(name => /^\d{3}-.+\.js$/.test(name))
    .sort();
  assert.ok(migrations.length > 0, 'Expected numbered migration files in server/migrations/');

  for (const mig of migrations) {
    assert.ok(
      wikiMdCombined.includes(mig),
      `Migration "${mig}" is missing from docs/wiki/*.md`
    );
    assert.ok(
      wikiHtml.includes(mig),
      `Migration "${mig}" is missing from docs/wiki/index.html`
    );
  }

  const routes = fs
    .readdirSync(path.join(ROOT, 'server/routes'))
    .filter(name => name.endsWith('.js'))
    .sort();
  assert.ok(routes.length > 0, 'Expected route modules in server/routes/');

  for (const route of routes) {
    const relRoute = `server/routes/${route}`;
    assert.ok(
      wikiMdCombined.includes(relRoute) || wikiMdCombined.includes(route),
      `Route module "${relRoute}" is missing from docs/wiki/*.md`
    );
    assert.ok(
      wikiHtml.includes(relRoute),
      `Route module "${relRoute}" is missing from docs/wiki/index.html`
    );
    assert.ok(
      archDoc.includes(route),
      `Route module "${route}" is missing from docs/architecture.md`
    );
  }
});

test('docs/wiki/index.html has zero external dependencies, valid internal anchors, and accessible inline SVGs', () => {
  const html = readRepoFile('docs/wiki/index.html');

  // Zero external script, stylesheet, or font URLs
  assert.doesNotMatch(
    html,
    /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i,
    'docs/wiki/index.html must not load external <script> assets'
  );
  assert.doesNotMatch(
    html,
    /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i,
    'docs/wiki/index.html must not load external <link> stylesheets or fonts'
  );
  assert.doesNotMatch(
    html,
    /@import\s+(?:url\()?["']?https?:\/\//i,
    'docs/wiki/index.html must not @import external stylesheets or fonts'
  );
  assert.doesNotMatch(
    html,
    /url\(\s*["']?https?:\/\//i,
    'docs/wiki/index.html must not reference external CSS url() assets'
  );

  // Every static internal #anchor target must resolve to an existing element id
  const ids = new Set([...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map(m => m[1]));
  assert.ok(ids.size > 0, 'Expected id attributes in docs/wiki/index.html');

  for (const match of html.matchAll(/\b(?:href|data-copy)\s*=\s*["']#([^"']+)["']/g)) {
    const targetId = match[1];
    assert.ok(
      ids.has(targetId),
      `docs/wiki/index.html references missing internal anchor "#${targetId}"`
    );
  }

  // Every inline <svg> must include role="img" and a non-empty aria-label
  const svgTags = [...html.matchAll(/<svg\b[^>]*>/gi)].map(m => m[0]);
  assert.ok(svgTags.length >= 4, `Expected at least 4 inline <svg> diagrams, found ${svgTags.length}`);
  for (const tag of svgTags) {
    assert.match(
      tag,
      /\brole\s*=\s*["']img["']/i,
      `Inline <svg> is missing role="img": ${tag}`
    );
    assert.match(
      tag,
      /\baria-label\s*=\s*["'][^"']+\S[^"']*["']/i,
      `Inline <svg> is missing a descriptive aria-label: ${tag}`
    );
  }
});
