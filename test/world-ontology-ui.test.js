const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const HELPERS_FILE = path.join(ROOT, 'frontend/lib/ontology-helpers.js');
const API_FILE = path.join(ROOT, 'frontend/lib/world-model-api.js');

function dataUrl(src) {
  return 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
}

let helpersPromise = null;
function loadHelpers() {
  if (!helpersPromise) {
    helpersPromise = import(dataUrl(fs.readFileSync(HELPERS_FILE, 'utf8')));
  }
  return helpersPromise;
}

let apiBundlePromise = null;
async function loadWorldModelApi() {
  if (!apiBundlePromise) {
    apiBundlePromise = (async () => {
      const runtimeStubUrl = dataUrl(`
        let _app = null;
        export function getApp() { return _app; }
        export function setAppForTests(inst) { _app = inst || null; return _app; }
      `);
      const hubStubUrl = dataUrl(`
        export function createAbort() { return { signal: undefined, stop() {}, stopped() { return false; } }; }
        export function isAbortError() { return false; }
        export async function parseResponseError(_r, msg) { return new Error(msg); }
        export async function readSSE() {}
      `);
      const apiSrc = fs
        .readFileSync(API_FILE, 'utf8')
        .replace('./app-runtime.js', runtimeStubUrl)
        .replace('./chat-event-hub.js', hubStubUrl);
      const [runtimeMod, apiMod] = await Promise.all([
        import(runtimeStubUrl),
        import(dataUrl(apiSrc)),
      ]);
      return { runtimeMod, apiMod };
    })();
  }
  return apiBundlePromise;
}

test('ontology-helpers: presets and partitionEntityLinks split outgoing, incoming, and symmetric edges', async () => {
  const {
    ENTITY_LINK_PRESETS,
    getLinkTypePreset,
    partitionEntityLinks,
    filterEntityLinks,
  } = await loadHelpers();

  assert.ok(ENTITY_LINK_PRESETS.length >= 8);
  assert.equal(getLinkTypePreset('allied_with')?.symmetric, true);
  assert.equal(getLinkTypePreset('controls')?.symmetric, false);
  assert.equal(getLinkTypePreset('nonexistent_type'), null);

  const links = [
    {
      id: 1,
      source_entity_id: 10,
      target_entity_id: 20,
      link_type: 'controls',
      label: '实际掌控',
      symmetric: false,
      note: '掌管盐铁',
      source_entity: { id: 10, name: '北境军团' },
      target_entity: { id: 20, name: '霜河渡口' },
    },
    {
      id: 2,
      source_entity_id: 30,
      target_entity_id: 10,
      link_type: 'member_of',
      symmetric: false,
      source_entity: { id: 30, name: '斥候营' },
      target_entity: { id: 10, name: '北境军团' },
    },
    {
      id: 3,
      source_entity_id: 40,
      target_entity_id: 10,
      link_type: 'allied_with',
      symmetric: true,
      note: '雪原盟约',
      source_entity: { id: 40, name: '南岭商盟' },
      target_entity: { id: 10, name: '北境军团' },
    },
    {
      id: 4,
      source_entity_id: 20,
      target_entity_id: 40,
      link_type: 'adjacent_to',
      symmetric: true,
    },
  ];

  const grouped = partitionEntityLinks(links, 10);
  assert.equal(grouped.outgoing.length, 1);
  assert.equal(grouped.outgoing[0].id, 1);
  assert.equal(grouped.outgoing[0].peer_entity_id, 20);

  assert.equal(grouped.incoming.length, 1);
  assert.equal(grouped.incoming[0].id, 2);
  assert.equal(grouped.incoming[0].peer_entity_id, 30);

  assert.equal(grouped.symmetric.length, 1);
  assert.equal(grouped.symmetric[0].id, 3);
  assert.equal(grouped.symmetric[0].peer_entity_id, 40);

  const filteredByType = filterEntityLinks(links, { linkType: 'allied_with' });
  assert.deepEqual(filteredByType.map((l) => l.id), [3]);

  const filteredByQuery = filterEntityLinks(links, { query: '霜河' });
  assert.deepEqual(filteredByQuery.map((l) => l.id), [1]);
});

test('ontology-helpers: all custom_guard starter templates pass client-side AST validation', async () => {
  const {
    CUSTOM_GUARD_TEMPLATES,
    validateCustomGuardConfig,
    buildStructuredGuardConfig,
    parseGuardConfigToStructured,
  } = await loadHelpers();

  assert.ok(CUSTOM_GUARD_TEMPLATES.length >= 3);
  for (const tpl of CUSTOM_GUARD_TEMPLATES) {
    const res = validateCustomGuardConfig(tpl.config);
    assert.equal(
      res.valid,
      true,
      `Template ${tpl.key} should be valid, got errors: ${res.errors.join('; ')}`,
    );
    assert.ok(res.stats.nodeCount >= 1);
    assert.ok(res.stats.maxDepth <= 6);

    const structured = parseGuardConfigToStructured(tpl.config);
    const rebuilt = buildStructuredGuardConfig(structured);
    const rebuiltRes = validateCustomGuardConfig(rebuilt);
    assert.equal(
      rebuiltRes.valid,
      true,
      `Rebuilt template ${tpl.key} should be valid, got errors: ${rebuiltRes.errors.join('; ')}`,
    );
  }
});

test('ontology-helpers: validateCustomGuardConfig rejects hostile payloads, prototype keys, invalid ops, and depth/node/array cap overflows', async () => {
  const { validateCustomGuardConfig } = await loadHelpers();

  // Invalid JSON syntax
  const badJson = validateCustomGuardConfig('{not valid json');
  assert.equal(badJson.valid, false);
  assert.ok(badJson.errors.some((e) => e.includes('JSON')));

  // Hostile unvalidated payload from proof_2_custom_guard
  const hostile = validateCustomGuardConfig({
    invalid_unchecked_field: true,
    expr: 'process.exit(1)',
  });
  assert.equal(hostile.valid, false);
  assert.ok(hostile.errors.some((e) => e.includes('invalid_unchecked_field')));
  assert.ok(hostile.errors.some((e) => e.includes('expr')));

  // Prototype pollution key in JSON string
  const protoKey = validateCustomGuardConfig(
    '{"version":1,"scope":"event","__proto__":{"polluted":true},"when":{"op":"exists","path":"change.new_value"}}',
  );
  assert.equal(protoKey.valid, false);
  assert.ok(protoKey.errors.some((e) => e.includes('__proto__')));

  // Prototype segment in path
  const protoPath = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: { op: 'eq', path: 'state.__proto__.polluted', value: true },
  });
  assert.equal(protoPath.valid, false);
  assert.ok(protoPath.errors.some((e) => e.includes('path')));

  // Unknown operator
  const badOp = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: { op: 'eval_js', path: 'change.new_value', value: '1+1' },
  });
  assert.equal(badOp.valid, false);
  assert.ok(badOp.errors.some((e) => e.includes('eval_js')));

  // Disallowed path prefix
  const badPrefix = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: { op: 'eq', path: 'process.env.SECRET', value: 'x' },
  });
  assert.equal(badPrefix.valid, false);

  // Depth > 6
  let deepNode = { op: 'eq', path: 'change.new_value', value: 'x' };
  for (let i = 0; i < 6; i++) {
    deepNode = { op: 'not', condition: deepNode };
  }
  const tooDeep = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: deepNode,
  });
  assert.equal(tooDeep.valid, false);
  assert.ok(tooDeep.errors.some((e) => e.includes('深度')));

  // Node count > 64
  const manyChildren = Array.from({ length: 65 }, (_, i) => ({
    op: 'eq',
    path: 'state.tag',
    value: `v${i}`,
  }));
  const tooManyNodes = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: { op: 'any', conditions: manyChildren },
  });
  assert.equal(tooManyNodes.valid, false);
  assert.ok(tooManyNodes.errors.some((e) => e.includes('64')));

  // Array literal size > 100
  const hugeList = Array.from({ length: 101 }, (_, i) => `k${i}`);
  const tooLargeArr = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    when: { op: 'in', path: 'change.new_value', value: hugeList },
  });
  assert.equal(tooLargeArr.valid, false);
  assert.ok(tooLargeArr.errors.some((e) => e.includes('100')));
});

test('world-model-api: exports and wires the 5 entity-link and rule dry-run functions', async () => {
  const { runtimeMod, apiMod } = await loadWorldModelApi();
  const expectedExports = [
    'listWorldEntityLinks',
    'createWorldEntityLink',
    'updateWorldEntityLink',
    'deleteWorldEntityLink',
    'testWorldRule',
  ];
  for (const name of expectedExports) {
    assert.equal(
      typeof apiMod[name],
      'function',
      `frontend/lib/world-model-api.js must export ${name}`,
    );
  }

  const calls = [];
  runtimeMod.setAppForTests({
    api: async (method, url, body) => {
      calls.push({ method, url, body });
      return { ok: true };
    },
  });

  try {
    await apiMod.listWorldEntityLinks('book/9', {
      entity_id: 3,
      link_type: 'controls',
      branch_id: '',
    });
    assert.deepEqual(calls.at(-1), {
      method: 'GET',
      url: '/api/books/book%2F9/world/entity-links?entity_id=3&link_type=controls',
      body: undefined,
    });

    await apiMod.createWorldEntityLink('book/9', {
      source_entity_id: 3,
      target_entity_id: 4,
      link_type: 'allied_with',
      symmetric: true,
    });
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      url: '/api/books/book%2F9/world/entity-links',
      body: {
        source_entity_id: 3,
        target_entity_id: 4,
        link_type: 'allied_with',
        symmetric: true,
      },
    });

    await apiMod.updateWorldEntityLink('book/9', 15, {
      label: '秘盟',
      note: '修订',
    });
    assert.deepEqual(calls.at(-1), {
      method: 'PATCH',
      url: '/api/books/book%2F9/world/entity-links/15',
      body: { label: '秘盟', note: '修订' },
    });

    await apiMod.deleteWorldEntityLink('book/9', 15);
    assert.deepEqual(calls.at(-1), {
      method: 'DELETE',
      url: '/api/books/book%2F9/world/entity-links/15',
      body: undefined,
    });

    await apiMod.testWorldRule('book/9', {
      rule_type: 'custom_guard',
      mode: 'event',
      config: { version: 1, scope: 'event', when: { op: 'exists', path: 'change.new_value' } },
    });
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      url: '/api/books/book%2F9/world/rules/test',
      body: {
        rule_type: 'custom_guard',
        mode: 'event',
        config: { version: 1, scope: 'event', when: { op: 'exists', path: 'change.new_value' } },
      },
    });
  } finally {
    runtimeMod.setAppForTests(null);
  }
});
