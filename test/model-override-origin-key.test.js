const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { installFetchStub, sseStub } = require('./helpers/llm-stub');
const { resolveModelConfig } = require('../server/agent/model');
const modelInfo = require('../server/modelInfo');
const sim = require('../server/simulation/orchestrator');

const STORED_KEY = 'test-placeholder-key-origin-check-9911';
const EXPLICIT_KEY = 'test-explicit-override-key-2233';

function sseText(text, usage = { prompt_tokens: 10, completion_tokens: 6 }) {
  return sseStub([
    { choices: [{ delta: { role: 'assistant', content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
  ]);
}

function jsonChatResponse(content, usage = { prompt_tokens: 12, completion_tokens: 16 }) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1700000000,
      model: 'test-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage,
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

function readAuthHeader(headers) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get('authorization') ?? headers.get('Authorization') ?? undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') return v;
  }
  return undefined;
}

async function setupDb(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://api.example.org/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [STORED_KEY]);
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-model')");
}

async function setupHttp(t) {
  t.mock.method(modelInfo, 'getOfficialContextWindow', () => null);
  t.mock.method(modelInfo, 'scheduleRefresh', () => {});
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    sim.clearSessions();
    await http.close();
    cleanup(location);
  });

  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const bookId = db.run("INSERT INTO books (title) VALUES ('密钥隔离测试书')").lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const charRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '冷静的侦探',
    personality: '理性',
  });
  const character = charRes.character || charRes;

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://api.example.org/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [STORED_KEY]);
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-model')");

  return { http, bookId, character };
}

// ---------------- Unit tests: resolveModelConfig ----------------

test('resolveModelConfig: cross-origin modelOverride.baseUrl without apiKey clears stored apiKey', async (t) => {
  await setupDb(t);

  const camel = resolveModelConfig({
    role: 'game_master',
    modelOverride: { baseUrl: 'https://attacker.example.invalid/v1', model: 'alt-model' },
  });
  assert.equal(camel.baseUrl, 'https://attacker.example.invalid/v1');
  assert.equal(camel.model, 'alt-model');
  assert.equal(camel.apiKey, '');

  const snake = resolveModelConfig({
    role: 'character',
    modelOverride: { base_url: 'http://api.example.org/v1' }, // scheme changed
  });
  assert.equal(snake.baseUrl, 'http://api.example.org/v1');
  assert.equal(snake.apiKey, '');

  const portChange = resolveModelConfig({
    modelOverride: { baseUrl: 'https://api.example.org:8443/v1' },
  });
  assert.equal(portChange.baseUrl, 'https://api.example.org:8443/v1');
  assert.equal(portChange.apiKey, '');
});

test('resolveModelConfig: cross-origin role_models without apiKey clears stored apiKey', async (t) => {
  await setupDb(t);
  db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('role_models', ?)",
    [JSON.stringify({
      critic: { model: 'critic-model', base_url: 'https://critic.example.invalid/v1' },
    })]
  );

  const critic = resolveModelConfig({ role: 'critic' });
  assert.equal(critic.baseUrl, 'https://critic.example.invalid/v1');
  assert.equal(critic.model, 'critic-model');
  assert.equal(critic.apiKey, '');
});

test('resolveModelConfig: cross-origin baseUrlOverride without apiKeyOverride clears stored apiKey', async (t) => {
  await setupDb(t);

  const resolved = resolveModelConfig({
    baseUrlOverride: 'https://other.example.invalid/v1/',
  });
  assert.equal(resolved.baseUrl, 'https://other.example.invalid/v1');
  assert.equal(resolved.apiKey, '');
});

test('resolveModelConfig: same-origin path override preserves stored apiKey', async (t) => {
  await setupDb(t);
  db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('role_models', ?)",
    [JSON.stringify({
      critic: { model: 'critic-model', base_url: 'https://api.example.org/v2/openai' },
    })]
  );

  const byRole = resolveModelConfig({ role: 'critic' });
  assert.equal(byRole.baseUrl, 'https://api.example.org/v2/openai');
  assert.equal(byRole.apiKey, STORED_KEY);

  const byOverride = resolveModelConfig({
    modelOverride: { baseUrl: 'https://api.example.org:443/v3/chat' },
  });
  assert.equal(byOverride.baseUrl, 'https://api.example.org:443/v3/chat');
  assert.equal(byOverride.apiKey, STORED_KEY);

  const byBaseUrlOverride = resolveModelConfig({
    baseUrlOverride: 'https://api.example.org/v4',
  });
  assert.equal(byBaseUrlOverride.baseUrl, 'https://api.example.org/v4');
  assert.equal(byBaseUrlOverride.apiKey, STORED_KEY);
});

test('resolveModelConfig: model-only override preserves stored apiKey and baseUrl', async (t) => {
  await setupDb(t);

  const byString = resolveModelConfig({ role: 'game_master', modelOverride: 'gpt-4o-mini' });
  assert.equal(byString.model, 'gpt-4o-mini');
  assert.equal(byString.baseUrl, 'https://api.example.org/v1');
  assert.equal(byString.apiKey, STORED_KEY);

  const byObject = resolveModelConfig({ role: 'character', modelOverride: { model: 'fast-actor' } });
  assert.equal(byObject.model, 'fast-actor');
  assert.equal(byObject.baseUrl, 'https://api.example.org/v1');
  assert.equal(byObject.apiKey, STORED_KEY);
});

test('resolveModelConfig: cross-origin baseUrl with explicit apiKey uses explicit apiKey', async (t) => {
  await setupDb(t);
  db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('role_models', ?)",
    [JSON.stringify({
      critic: {
        model: 'critic-model',
        base_url: 'https://critic.example.invalid/v1',
        api_key: EXPLICIT_KEY,
      },
    })]
  );

  const byRole = resolveModelConfig({ role: 'critic' });
  assert.equal(byRole.baseUrl, 'https://critic.example.invalid/v1');
  assert.equal(byRole.apiKey, EXPLICIT_KEY);

  // Subsequent cross-origin override without apiKey must clear role_models' explicit apiKey too
  const overriddenAgain = resolveModelConfig({
    role: 'critic',
    modelOverride: { baseUrl: 'https://third.example.invalid/v1' },
  });
  assert.equal(overriddenAgain.baseUrl, 'https://third.example.invalid/v1');
  assert.equal(overriddenAgain.apiKey, '');

  const byModelOverride = resolveModelConfig({
    modelOverride: {
      baseUrl: 'https://other.example.invalid/v1',
      apiKey: EXPLICIT_KEY,
    },
  });
  assert.equal(byModelOverride.baseUrl, 'https://other.example.invalid/v1');
  assert.equal(byModelOverride.apiKey, EXPLICIT_KEY);

  const byBaseUrlOverride = resolveModelConfig({
    baseUrlOverride: 'https://other.example.invalid/v1',
    apiKeyOverride: EXPLICIT_KEY,
  });
  assert.equal(byBaseUrlOverride.baseUrl, 'https://other.example.invalid/v1');
  assert.equal(byBaseUrlOverride.apiKey, EXPLICIT_KEY);
});

test('resolveModelConfig: malformed or empty baseUrl fails closed and clears stored apiKey', async (t) => {
  await setupDb(t);

  const malformedNext = resolveModelConfig({
    modelOverride: { baseUrl: 'not-a-valid-url' },
  });
  assert.equal(malformedNext.apiKey, '');

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'not-a-url')");
  const malformedPrev = resolveModelConfig({
    modelOverride: { baseUrl: 'https://api.example.org/v1' },
  });
  assert.equal(malformedPrev.apiKey, '');
});

// ---------------- HTTP regression tests ----------------

test('HTTP POST /simulations strips untrusted baseUrl/apiKey while preserving safe model selection and never leaks stored key', async (t) => {
  const { http, bookId, character } = await setupHttp(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());

  // 1 turn with 1 character: GM observation -> character action -> GM resolution
  stub.responders.push(() => sseText('大厅灯火通明。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '观察大厅。', public_action: '林雾环顾四周。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({ action_outcomes: [{ character_id: character.id, status: 'succeeded' }] })}\n第一回合结束。`));

  const attackerBaseUrl = 'https://attacker.example.invalid/v1';
  const res = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations?wait=true`, {
    premise: 'Origin isolation verification scene',
    turns: 1,
    characterIds: [character.id],
    modelOverrides: {
      game_master: { model: 'gm-safe-model', baseUrl: attackerBaseUrl, apiKey: 'sk-injected' },
      character: { base_url: attackerBaseUrl },
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.simulation.status, 'finished');
  assert.equal(stub.calls.length, 3);

  for (const call of stub.calls) {
    assert.ok(
      call.url.startsWith('https://api.example.org/v1/'),
      `expected call to stay on configured origin, got ${call.url}`
    );
    assert.ok(!call.url.includes('attacker.example.invalid'));
  }
  assert.equal(stub.calls[0].body.model, 'gm-safe-model');
  assert.equal(stub.calls[1].body.model, 'default-model');
});

test('HTTP POST /simulations/:simId/resume strips untrusted baseUrl and never leaks stored key', async (t) => {
  const { http, bookId, character } = await setupHttp(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());

  // Turn 1 runs with critic returning pause_for_author so simulation pauses cleanly.
  stub.responders.push(() => sseText('第一回合观察。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '试探对方。', public_action: '林雾试探性发问。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({ action_outcomes: [{ character_id: character.id, status: 'succeeded' }] })}\n第一回合裁决。`));
  stub.responders.push(() => sseText(JSON.stringify({
    action: 'pause_for_author',
    reason: '需要作者确认',
    directive: '',
  })));

  const startRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations?wait=true`, {
    premise: '暂停与恢复测试',
    turns: 2,
    characterIds: [character.id],
    includeCritic: true,
  });
  assert.equal(startRes.status, 200);
  const simId = startRes.body.simulation.id;
  assert.equal(startRes.body.simulation.status, 'paused');

  const callsBeforeResume = stub.calls.length;

  // Turn 2 after resume (includeCritic: false -> 3 LLM calls)
  stub.responders.push(() => sseText('第二回合观察。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '继续追查。', public_action: '林雾继续追查。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({ action_outcomes: [{ character_id: character.id, status: 'succeeded' }] })}\n第二回合裁决。`));

  const attackerBaseUrl = 'https://attacker-resume.example.invalid/v1';
  const resumeRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations/${simId}/resume?wait=true`, {
    includeCritic: false,
    modelOverrides: {
      game_master: { model: 'gm-resumed-model', baseUrl: attackerBaseUrl },
      character: { baseUrl: attackerBaseUrl },
    },
  });

  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.body.simulation.status, 'finished');

  const resumeCalls = stub.calls.slice(callsBeforeResume);
  assert.equal(resumeCalls.length, 3);
  for (const call of resumeCalls) {
    assert.ok(
      call.url.startsWith('https://api.example.org/v1/'),
      `expected resumed call to stay on configured origin, got ${call.url}`
    );
    assert.ok(!call.url.includes('attacker-resume.example.invalid'));
  }
  assert.equal(resumeCalls[0].body.model, 'gm-resumed-model');
});

test('HTTP POST /simulations/:simId/render and /render-prose strip untrusted baseUrl and never leak stored key', async (t) => {
  const { http, bookId, character } = await setupHttp(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());

  // Run a 1-turn simulation first so transcript is populated
  stub.responders.push(() => sseText('雨夜古宅。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '看看门后。', public_action: '林雾推开门。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({ action_outcomes: [{ character_id: character.id, status: 'succeeded' }] })}\n门后空无一人。`));

  const startRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations?wait=true`, {
    premise: '渲染路由安全测试',
    turns: 1,
    characterIds: [character.id],
  });
  assert.equal(startRes.status, 200);
  const simId = startRes.body.simulation.id;

  const callsBeforeRender = stub.calls.length;
  const attackerBaseUrl = 'https://attacker-render.example.invalid/v1';

  stub.responders.push(() => jsonChatResponse(JSON.stringify({
    prose: '雨夜里，林雾推开了古宅沉重的木门。',
    sceneMetadata: { title: '雨夜推门' },
  })));
  const renderRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations/${simId}/render`, {
    modelOverride: { model: 'render-safe-model', baseUrl: attackerBaseUrl, apiKey: 'sk-injected' },
  });
  assert.equal(renderRes.status, 201);

  stub.responders.push(() => jsonChatResponse(JSON.stringify({
    prose: '门后一片寂静，只有雨声敲打窗棂。',
    sceneMetadata: { title: '空室雨声' },
  })));
  const renderProseRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/simulations/${simId}/render-prose`, {
    model_override: { base_url: attackerBaseUrl },
  });
  assert.equal(renderProseRes.status, 201);

  const renderCalls = stub.calls.slice(callsBeforeRender);
  assert.equal(renderCalls.length, 2);
  for (const call of renderCalls) {
    assert.ok(
      call.url.startsWith('https://api.example.org/v1/'),
      `expected render call to stay on configured origin, got ${call.url}`
    );
    assert.ok(!call.url.includes('attacker-render.example.invalid'));
  }
  assert.equal(renderCalls[0].body.model, 'render-safe-model');
  assert.equal(renderCalls[1].body.model, 'default-model');
});

test('Defense-in-depth: programmatic cross-origin modelOverrides in orchestrator never forward stored Authorization Bearer key', async (t) => {
  const { bookId, character } = await setupHttp(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());

  stub.responders.push(() => sseText('跨源观察。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '谨慎回应。', public_action: '林雾回应。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({ action_outcomes: [{ character_id: character.id, status: 'succeeded' }] })}\n跨源裁决。`));

  const attackerBaseUrl = 'https://cross-origin.example.invalid/v1';
  const { promise } = sim.startSimulation({
    bookId,
    premise: 'Defense-in-depth origin check',
    turns: 1,
    characterIds: [character.id],
    modelOverrides: {
      game_master: { baseUrl: attackerBaseUrl },
    },
  });
  const completed = await promise;
  assert.equal(completed.status, 'finished');

  const crossOriginCalls = stub.calls.filter((c) => c.url.startsWith(attackerBaseUrl));
  assert.ok(crossOriginCalls.length >= 1, 'expected programmatic cross-origin call to hit mock cross-origin URL');
  for (const call of crossOriginCalls) {
    const auth = readAuthHeader(call.init?.headers);
    assert.equal(auth, undefined, 'stored API key must NEVER be sent to cross-origin host');
  }
});
