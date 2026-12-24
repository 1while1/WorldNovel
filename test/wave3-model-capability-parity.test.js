// Wave 3: Built-in 11-Model Capability Parity Test.
// Verifies all 11 built-in models in server/modelProfiles.js against detectModelCapabilities,
// applyModelCapabilitiesToBody, buildModelOptions, and outputBudgetFor in server/runtime/model-options.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const modelProfiles = require('../server/modelProfiles');
const { resolveContextWindow } = require('../server/llm');
const {
  detectModelCapabilities,
  applyModelCapabilitiesToBody,
  buildModelOptions,
  outputBudgetFor,
  BUILTIN_CAPABILITY_ENTRIES,
  REASONING_WATCHDOG_MS,
  OUTPUT_TOKEN_FLOOR,
  OUTPUT_TOKEN_CEIL,
} = require('../server/runtime/model-options');

function setSetting(key, value) {
  db.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, String(value)]
  );
}

test('all 11 built-in models in server/modelProfiles.js have exact capability parity in detectModelCapabilities', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const builtins = modelProfiles.loadProfiles().filter(p => p.builtin);
  const builtinModels = builtins.flatMap(p => p.models);
  assert.equal(builtinModels.length, 11, `Expected exactly 11 built-in models, found ${builtinModels.length}: ${builtinModels.join(', ')}`);

  for (const model of builtinModels) {
    assert.ok(
      Object.hasOwn(BUILTIN_CAPABILITY_ENTRIES, model.toLowerCase()),
      `Built-in model "${model}" must be registered in BUILTIN_CAPABILITY_ENTRIES`
    );

    // Direct name, provider-prefixed name, and uppercase variant must resolve identically
    for (const variant of [model, `provider/${model}`, model.toUpperCase()]) {
      const caps = detectModelCapabilities(variant);
      assert.equal(caps.isReasoning, true, `${variant}: expected isReasoning === true`);
      assert.equal(caps.omitTemperature, false, `${variant}: standard wire protocol must keep temperature`);
      assert.equal(caps.useMaxCompletionTokens, false, `${variant}: standard wire protocol must keep max_tokens`);
      assert.equal(caps.supportsThinkingToggle, true, `${variant}: expected supportsThinkingToggle === true`);
      assert.equal(caps.watchdogMs, REASONING_WATCHDOG_MS, `${variant}: expected reasoning watchdog (${REASONING_WATCHDOG_MS}ms)`);
    }

    // Wire-body compatibility: temperature and max_tokens must be preserved verbatim
    const sampleBody = { model, temperature: 0.7, max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] };
    const rewrittenObj = applyModelCapabilitiesToBody(sampleBody, model);
    assert.equal(rewrittenObj.temperature, 0.7, `${model}: temperature must not be stripped`);
    assert.equal(rewrittenObj.max_tokens, 4096, `${model}: max_tokens must not be renamed`);
    assert.equal(Object.hasOwn(rewrittenObj, 'max_completion_tokens'), false, `${model}: must not inject max_completion_tokens`);

    const sampleJson = JSON.stringify(sampleBody);
    assert.equal(applyModelCapabilitiesToBody(sampleJson, model), sampleJson, `${model}: string body must remain byte-identical`);
  }
});

test('all 11 built-in models maintain valid context window, max_output_tokens clamping, and role-based thinking routing', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const builtins = modelProfiles.loadProfiles().filter(p => p.builtin);
  setSetting('context_window', '32768');

  for (const profile of builtins) {
    setSetting('base_url', profile.base_url);
    for (const model of profile.models) {
      // Context window resolution
      const win = resolveContextWindow(model);
      assert.equal(win, 32768, `${model}: resolveContextWindow should honor configured 32768 window`);

      // Standard chat & agent budgets
      const chatOpts = buildModelOptions({ model, settings: {}, operation: 'chat' });
      const agentOpts = buildModelOptions({ model, settings: {}, operation: 'agent' });
      assert.ok(
        chatOpts.maxOutputTokens >= OUTPUT_TOKEN_FLOOR && chatOpts.maxOutputTokens <= OUTPUT_TOKEN_CEIL,
        `${model}: chat maxOutputTokens (${chatOpts.maxOutputTokens}) out of bounds`
      );
      assert.ok(
        agentOpts.maxOutputTokens >= OUTPUT_TOKEN_FLOOR && agentOpts.maxOutputTokens <= chatOpts.maxOutputTokens,
        `${model}: agent maxOutputTokens (${agentOpts.maxOutputTokens}) invalid relative to chat (${chatOpts.maxOutputTokens})`
      );
      assert.equal(chatOpts.watchdogMs, REASONING_WATCHDOG_MS);
      assert.equal(agentOpts.watchdogMs, REASONING_WATCHDOG_MS);

      // Role-based thinking routing: utility_json / verification / compact disable thinking by default on toggle-capable models
      for (const role of ['utility_json', 'verification', 'compact']) {
        const roleOpts = buildModelOptions({ model, settings: {}, operation: 'chat', role });
        assert.equal(
          roleOpts.requestOverrides.enable_thinking,
          false,
          `${model} (${role}): expected enable_thinking:false for structured role`
        );
        assert.ok(roleOpts.maxOutputTokens >= 1024, `${model} (${role}): expected >= 1024 output tokens`);
      }

      // When thinking is kept enabled (summarization), reasoning headroom is added
      const sumOpts = buildModelOptions({ model, settings: {}, operation: 'chat', role: 'summarization' });
      assert.equal(Object.hasOwn(sumOpts.requestOverrides, 'enable_thinking'), false);
      assert.equal(sumOpts.maxOutputTokens, 4096, `${model} (summarization): expected 2048 content + 2048 reasoning headroom`);

      // Cached model_info.max_output_tokens clamping
      db.run(
        `INSERT INTO model_info (base_url, model, context_length, max_output_tokens, fetched_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(base_url, model) DO UPDATE SET context_length = excluded.context_length, max_output_tokens = excluded.max_output_tokens, fetched_at = excluded.fetched_at`,
        [profile.base_url, model, 65536, 2048, new Date().toISOString()]
      );
      const clampedChat = outputBudgetFor(model, 'chat');
      assert.equal(clampedChat, 2048, `${model}: outputBudgetFor must clamp to cached max_output_tokens (2048)`);
    }
  }
});

test('strict wire-protocol reasoning models vs non-reasoning models preserve distinct parameter compatibility', () => {
  for (const strictModel of ['o1', 'o3-mini', 'gpt-5', 'deepseek-reasoner', 'qwq-32b']) {
    const caps = detectModelCapabilities(strictModel);
    assert.equal(caps.isReasoning, true, `${strictModel}: isReasoning`);
    assert.equal(caps.omitTemperature, true, `${strictModel}: omitTemperature`);
    assert.equal(caps.useMaxCompletionTokens, true, `${strictModel}: useMaxCompletionTokens`);
    assert.equal(caps.watchdogMs, REASONING_WATCHDOG_MS);

    const rewritten = applyModelCapabilitiesToBody({ model: strictModel, temperature: 0.7, max_tokens: 2048 }, strictModel);
    assert.equal(Object.hasOwn(rewritten, 'temperature'), false, `${strictModel}: must omit temperature`);
    assert.equal(Object.hasOwn(rewritten, 'max_tokens'), false, `${strictModel}: must rename max_tokens`);
    assert.equal(rewritten.max_completion_tokens, 2048, `${strictModel}: must set max_completion_tokens`);
  }

  for (const standardModel of ['gpt-4o', 'gpt-4o-mini', 'deepseek-chat']) {
    const caps = detectModelCapabilities(standardModel);
    assert.equal(caps.isReasoning, false, `${standardModel}: isReasoning must be false`);
    assert.equal(caps.omitTemperature, false);
    assert.equal(caps.useMaxCompletionTokens, false);
    assert.ok(caps.watchdogMs < REASONING_WATCHDOG_MS, `${standardModel}: non-reasoning uses standard watchdog`);
  }
});
