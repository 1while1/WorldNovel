const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const urlGuard = require('../server/urlGuard');
const settingsRouter = require('../server/routes/settings');
const modelInfo = require('../server/modelInfo');
const { llmConfig } = require('../server/llm');

const OLD_KEY = 'sk-old-secret-0123456789abcdef';
const NEW_KEY = 'sk-new-secret-fedcba9876543210';

async function apiSetup(t) {
  // 读取上下文上限会在缓存未命中时隐式刷新。隔离这条路径，避免跨用例占用刷新锁，
  // 让下面的请求头断言只观察设置路由显式触发的 scheduleRefresh。
  t.mock.method(modelInfo, 'getOfficialContextWindow', () => null);
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });
  return { http };
}

function readSetting(key) {
  const row = db.get('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : undefined;
}

function stubScheduleRefresh(t, handler = () => {}) {
  const orig = modelInfo.scheduleRefresh;
  modelInfo.scheduleRefresh = handler;
  t.after(() => {
    modelInfo.scheduleRefresh = orig;
  });
}

// ---------------- 单元测试：origin 比较辅助函数 ----------------
test('parseUrlOrigin 与 hasBaseUrlOriginChanged：同源路径变化保持不变，异源/空旧值/畸形旧值判定为变化', () => {
  assert.equal(urlGuard.parseUrlOrigin('https://api.example.com/v1'), 'https://api.example.com');
  assert.equal(urlGuard.parseUrlOrigin('https://api.example.com:443/v2'), 'https://api.example.com');
  assert.equal(urlGuard.parseUrlOrigin(''), null);
  assert.equal(urlGuard.parseUrlOrigin('not-a-valid-url'), null);

  // 同 origin 仅路径/默认端口变化 -> false
  assert.equal(urlGuard.hasBaseUrlOriginChanged('https://api.example.com/v1', 'https://api.example.com/v2/chat'), false);
  assert.equal(urlGuard.hasBaseUrlOriginChanged('https://api.example.com:443/v1', 'https://api.example.com/v2'), false);
  assert.equal(settingsRouter.isBaseUrlOriginChanged('https://API.EXAMPLE.COM/v1', 'https://api.example.com/v2'), false);

  // host / scheme / port 变化 -> true
  assert.equal(urlGuard.hasBaseUrlOriginChanged('https://api.example.com/v1', 'https://other.example.com/v1'), true);
  assert.equal(urlGuard.hasBaseUrlOriginChanged('https://api.example.com/v1', 'http://api.example.com/v1'), true);
  assert.equal(urlGuard.hasBaseUrlOriginChanged('https://api.example.com/v1', 'https://api.example.com:8443/v1'), true);

  // 旧值为空或畸形，迁移到新非空 base_url -> true
  assert.equal(urlGuard.hasBaseUrlOriginChanged('', 'https://api.example.com/v1'), true);
  assert.equal(urlGuard.hasBaseUrlOriginChanged(undefined, 'https://api.example.com/v1'), true);
  assert.equal(urlGuard.hasBaseUrlOriginChanged('malformed-url', 'https://api.example.com/v1'), true);

  // 自定义 origin 清空回落到默认渠道 -> true
  assert.equal(settingsRouter.isBaseUrlOriginChanged('https://custom.example.com/v1', ''), true);
  // 空到空 -> false
  assert.equal(settingsRouter.isBaseUrlOriginChanged('', ''), false);
});

// ---------------- API 测试：PUT /api/settings ----------------
test('PUT /api/settings：更新非 URL 字段与同源路径变更均保留既有 api_key', async t => {
  stubScheduleRefresh(t);
  const { http } = await apiSetup(t);
  db.run("INSERT INTO settings (key, value) VALUES ('base_url', 'https://api.example.com/v1')");
  db.run("INSERT INTO settings (key, value) VALUES ('api_key', ?)", [OLD_KEY]);

  const nonUrl = await json(http.baseUrl, 'PUT', '/api/settings', {
    model: 'new-model',
    system_prompt: 'new prompt',
    context_window: '64000',
  });
  assert.equal(nonUrl.status, 200);
  assert.equal(nonUrl.body.settings.api_key_set, true);
  assert.equal(readSetting('api_key'), OLD_KEY);

  const sameOrigin = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://api.example.com/v2/openai',
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.body.settings.base_url, 'https://api.example.com/v2/openai');
  assert.equal(sameOrigin.body.settings.api_key_set, true);
  assert.equal(readSetting('api_key'), OLD_KEY);
});

test('PUT /api/settings：切换 base_url origin 且未给新 key 时，先清空 api_key 再 scheduleRefresh 且不发送 Authorization 头', async t => {
  const { http } = await apiSetup(t);
  db.run("INSERT INTO settings (key, value) VALUES ('base_url', 'https://api.example.com/v1')");
  db.run("INSERT INTO settings (key, value) VALUES ('api_key', ?)", [OLD_KEY]);

  // 仅模拟测试域名的解析，保留出站校验和请求头断言。
  const dns = require('node:dns').promises;
  const lookup = dns.lookup;
  t.mock.method(dns, 'lookup', async (host, options) => {
    if (host === 'new-host.example.com') return [{ address: '93.184.216.34', family: 4 }];
    return lookup(host, options);
  });
  const capturedRequests = [];
  const origFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://new-host.example.com')) {
      capturedRequests.push({ url: urlStr, headers: { ...(init.headers || {}) } });
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(url, init);
  };
  t.after(() => {
    global.fetch = origFetch;
  });

  const res = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://new-host.example.com/v1',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.settings.base_url, 'https://new-host.example.com/v1');
  assert.equal(res.body.settings.api_key_set, false);
  assert.equal(res.body.settings.api_key_masked, '');
  assert.equal(readSetting('api_key'), '');
  assert.equal(llmConfig().apiKey, '');

  // 等待 scheduleRefresh 异步 fetch 完成
  await t.waitFor(() => capturedRequests.length > 0, { timeout: 2000 });
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0].url, 'https://new-host.example.com/v1/models');
  assert.equal(capturedRequests[0].headers.Authorization, undefined);
});

test('PUT /api/settings：切换 origin 时传空串 api_key 也会清空；传新非空 api_key 则保存新 key', async t => {
  stubScheduleRefresh(t);
  const { http } = await apiSetup(t);
  db.run("INSERT INTO settings (key, value) VALUES ('base_url', 'https://api.example.com/v1')");
  db.run("INSERT INTO settings (key, value) VALUES ('api_key', ?)", [OLD_KEY]);

  // 异源 + 空串 api_key（不带 clear_api_key）仍必须清空旧 key
  const cleared = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://api.example.com:8443/v1',
    api_key: '   ',
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.settings.api_key_set, false);
  assert.equal(readSetting('api_key'), '');

  // 先恢复旧 key，再验证异源 + 新非空 key 保存新 key
  db.run("UPDATE settings SET value = ? WHERE key = 'api_key'", [OLD_KEY]);
  const replaced = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://another.example.com/v1',
    api_key: NEW_KEY,
  });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.settings.api_key_set, true);
  assert.equal(readSetting('api_key'), NEW_KEY);
});

test('PUT /api/settings：旧 base_url 为空或畸形时，切换到新非空 base_url 无新 key 必须清空 api_key', async t => {
  stubScheduleRefresh(t);
  const { http } = await apiSetup(t);
  db.run("INSERT INTO settings (key, value) VALUES ('api_key', ?)", [OLD_KEY]);

  const fromEmpty = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://first.example.com/v1',
  });
  assert.equal(fromEmpty.status, 200);
  assert.equal(fromEmpty.body.settings.api_key_set, false);
  assert.equal(readSetting('api_key'), '');

  // 畸形旧 base_url + 有旧 key
  db.run("UPDATE settings SET value = 'not-a-url' WHERE key = 'base_url'");
  db.run("UPDATE settings SET value = ? WHERE key = 'api_key'", [OLD_KEY]);
  const fromMalformed = await json(http.baseUrl, 'PUT', '/api/settings', {
    base_url: 'https://second.example.com/v1',
  });
  assert.equal(fromMalformed.status, 200);
  assert.equal(fromMalformed.body.settings.api_key_set, false);
  assert.equal(readSetting('api_key'), '');
});

// ---------------- API 测试：PUT /api/settings/model-profiles/:id ----------------
test('PUT /api/settings/model-profiles/:id：同源路径变化保留 key，异源无新 key 清空并同步活动设置，异源带新 key 保存新 key', async t => {
  stubScheduleRefresh(t);
  const { http } = await apiSetup(t);

  const created = await json(http.baseUrl, 'POST', '/api/settings/model-profiles', {
    name: '自定义服务商',
    base_url: 'https://provider-a.example.com/v1',
    api_key: OLD_KEY,
    models: ['m1'],
  });
  assert.equal(created.status, 200);
  const id = created.body.profile.id;

  const activated = await json(http.baseUrl, 'POST', `/api/settings/model-profiles/${id}/activate`, { model: 'm1' });
  assert.equal(activated.status, 200);
  assert.equal(readSetting('api_key'), OLD_KEY);

  // 1. 同源仅路径变化 -> 保留 key
  const sameOrigin = await json(http.baseUrl, 'PUT', `/api/settings/model-profiles/${id}`, {
    base_url: 'https://provider-a.example.com/v2/chat',
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.body.profiles.find(p => p.id === id).api_key_set, true);
  assert.equal(readSetting('api_key'), OLD_KEY);

  // 2. 异源且未提供新 key -> 清空 profile.api_key 且 syncActiveSettings 清空 settings.api_key
  const diffOrigin = await json(http.baseUrl, 'PUT', `/api/settings/model-profiles/${id}`, {
    base_url: 'https://provider-b.example.com/v1',
  });
  assert.equal(diffOrigin.status, 200);
  const updated = diffOrigin.body.profiles.find(p => p.id === id);
  assert.equal(updated.base_url, 'https://provider-b.example.com/v1');
  assert.equal(updated.api_key_set, false);
  assert.equal(updated.api_key_masked, '');
  assert.equal(readSetting('base_url'), 'https://provider-b.example.com/v1');
  assert.equal(readSetting('api_key'), '');
  assert.equal(llmConfig().apiKey, '');

  // 3. 异源且提供新非空 key -> 保存新 key 并同步活动设置
  const withNewKey = await json(http.baseUrl, 'PUT', `/api/settings/model-profiles/${id}`, {
    base_url: 'https://provider-c.example.com/v1',
    api_key: NEW_KEY,
  });
  assert.equal(withNewKey.status, 200);
  const replaced = withNewKey.body.profiles.find(p => p.id === id);
  assert.equal(replaced.api_key_set, true);
  assert.equal(readSetting('base_url'), 'https://provider-c.example.com/v1');
  assert.equal(readSetting('api_key'), NEW_KEY);
  assert.equal(llmConfig().apiKey, NEW_KEY);
});

test('PUT /api/settings/model-profiles/:id：旧 profile.base_url 畸形/为空且无新 key 时清空 profile.api_key', async t => {
  stubScheduleRefresh(t);
  const { http } = await apiSetup(t);

  const created = await json(http.baseUrl, 'POST', '/api/settings/model-profiles', {
    name: '脏数据服务商',
    base_url: 'https://provider-a.example.com/v1',
    api_key: OLD_KEY,
    models: ['m1'],
  });
  const id = created.body.profile.id;

  // 模拟库中存在畸形 base_url
  const stored = JSON.parse(readSetting('model_profiles'));
  const target = stored.find(p => p.id === id);
  target.base_url = 'not-a-url';
  db.run("UPDATE settings SET value = ? WHERE key = 'model_profiles'", [JSON.stringify(stored)]);

  const res = await json(http.baseUrl, 'PUT', `/api/settings/model-profiles/${id}`, {
    base_url: 'https://provider-b.example.com/v1',
    api_key: '',
  });
  assert.equal(res.status, 200);
  const updated = res.body.profiles.find(p => p.id === id);
  assert.equal(updated.api_key_set, false);
  assert.equal(updated.api_key_masked, '');
});
