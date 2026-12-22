// SSRF 防护专项回归测试：覆盖词法绕过、IPv4/IPv6/IPv4-mapped 私有段、DNS 解析校验、
// 连接期 IP 固定、重定向拦截，以及 modelInfo / llm / agent/model 全链路 fail-closed。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const {
  isPrivateIp,
  isPrivateHostname,
  assertPublicBaseUrl,
  resolvePublicAddresses,
  createPinnedDispatcher,
  guardedFetch,
} = require('../server/urlGuard');
const { fetchChatCompletion, postChatJson } = require('../server/llm');
const { refreshModelInfo } = require('../server/modelInfo');
const { getModel } = require('../server/agent/model');

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  const restore = () => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function listenRawServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

test('urlGuard 词法与 IP 段：拒绝 localhost 变体、十六进制/点分 IPv4-mapped IPv6、fe80::/10、ULA、CGNAT、NAT64、discard', () => {
  const blockedHosts = [
    // localhost 与尾随点变体
    'localhost',
    'localhost.',
    'LOCALHOST.',
    'sub.localhost',
    'a.b.localhost.',
    '127.0.0.1.',
    'service.local.',
    'api.internal.',
    'router.lan.',
    // 点分与十六进制 IPv4-mapped IPv6（回环、元数据、私网、CGNAT）
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::ffff:a00:1',
    '::ffff:172.16.0.1',
    '::ffff:192.168.1.1',
    '::ffff:c0a8:101',
    '::ffff:100.64.0.1',
    '::ffff:6440:1',
    // IPv6 链路本地 fe80::/10（含 fe90::1 与 febf::1）、ULA fc00::/7、NAT64、discard、回环/未指定
    '::',
    '::1',
    'fe80::1',
    'fe80::1%eth0',
    'fe90::1',
    'fea0::1',
    'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    'fc00::1',
    'fd12:3456:789a::1',
    '64:ff9b::127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::8.8.8.8',
    '64:ff9b:1::1',
    '100::1',
    'ff02::1',
    '2001:db8::1',
    '2002:7f00:0001::1',
    // IPv4 私有/回环/CGNAT/链路本地/组播/保留
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '224.0.0.1',
    '240.0.0.1',
  ];
  for (const host of blockedHosts) {
    assert.equal(isPrivateHostname(host), true, `${host} 应被判为私网/保留地址`);
  }

  const publicHosts = [
    'api.openai.com',
    'apihub.agnes-ai.com',
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
  ];
  for (const host of publicHosts) {
    assert.equal(isPrivateHostname(host), false, `${host} 应被判为公网地址`);
  }

  assert.equal(isPrivateIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isPrivateIp('fe90::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
});

test('assertPublicBaseUrl：URL 形态绕过（含 WHATWG URL 十六进制归一化）一律拒绝', () => {
  return withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', undefined, () => {
    const blockedUrls = [
      'http://localhost./v1',
      'http://sub.localhost/v1',
      'https://a.b.localhost.:8080/v1',
      'http://[::ffff:127.0.0.1]/v1',
      'http://[::ffff:7f00:1]/v1',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/v1',
      'http://[fe90::1]/v1',
      'http://[fc00::1]/v1',
      'http://[64:ff9b::127.0.0.1]/v1',
      'http://[100::1]/v1',
      'http://100.64.0.1/v1',
      'http://2130706433/v1', // 127.0.0.1 十进制整数形态
      'http://0x7f000001/v1', // 127.0.0.1 十六进制形态
      'file:///etc/passwd',
    ];
    for (const u of blockedUrls) {
      assert.throws(
        () => assertPublicBaseUrl(u),
        err => err.code === 'URL_GUARD_BLOCKED',
        `${u} 应被 assertPublicBaseUrl 拒绝`
      );
    }
  });
});

test('DNS 解析校验：域名解析到私网 IP（含混合公私网结果）在发包与携带凭证前即被拒绝', async () => {
  await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', undefined, async () => {
    const privateAnswers = [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [{ address: '10.0.0.5', family: 4 }],
      [{ address: '100.64.0.2', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: 'fe90::1', family: 6 }],
      [{ address: '::ffff:7f00:1', family: 6 }],
      // 混合公网 + 私网：只要存在任意一个私网 IP 即拒绝
      [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    ];

    for (const records of privateAnswers) {
      let fetchCalled = false;
      await assert.rejects(
        guardedFetch(
          'https://rebind.example.com/v1/chat/completions',
          { headers: { Authorization: 'Bearer sk-secret-never-send' } },
          {
            lookup: async () => records,
            fetchImpl: async () => {
              fetchCalled = true;
              throw new Error('fetch should never be called');
            },
          }
        ),
        err => err.code === 'URL_GUARD_BLOCKED'
      );
      assert.equal(fetchCalled, false, `解析到 ${JSON.stringify(records)} 时不得调用 fetch 或外发凭证`);
    }
  });
});

test('DNS 固定 dispatcher：公网解析后传递 redirect=error 与 pinned dispatcher，且保留原始 Host', async () => {
  await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', undefined, async () => {
    const resolved = await resolvePublicAddresses('https://public-api.example.com/v1/models', {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.deepEqual(resolved.addresses, [{ address: '93.184.216.34', family: 4 }]);

    let seenInit = null;
    const res = await guardedFetch(
      'https://public-api.example.com/v1/models',
      { headers: { Authorization: 'Bearer sk-public' } },
      {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, init) => {
          seenInit = { url, init };
          return { ok: true, status: 200 };
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(seenInit.url, 'https://public-api.example.com/v1/models');
    assert.equal(seenInit.init.redirect, 'error');
    assert.ok(seenInit.init.dispatcher, '公网域名请求应挂载 pinned dispatcher');
  });

  // 验证 pinned dispatcher 在真实 HTTP 连接中只连接固定 IP 并保留原始 Host 头
  let receivedHost = '';
  const srv = await listenRawServer((req, res) => {
    receivedHost = req.headers.host;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const dispatcher = createPinnedDispatcher('pinned-host.example.com', [{ address: '127.0.0.1', family: 4 }]);
    try {
      const res = await fetch(`http://pinned-host.example.com:${srv.port}/ping`, {
        dispatcher,
        redirect: 'error',
      });
      assert.equal(res.status, 200);
      assert.equal(receivedHost, `pinned-host.example.com:${srv.port}`);
    } finally {
      await dispatcher.close();
    }
  } finally {
    await srv.close();
  }
});

test('重定向拦截：上游返回 302 指向另一服务时直接失败，目标服务收不到任何请求或凭证', async () => {
  let targetHits = 0;
  const targetSrv = await listenRawServer((req, res) => {
    targetHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ leakedAuth: req.headers.authorization || '' }));
  });
  const redirectSrv = await listenRawServer((_req, res) => {
    res.writeHead(302, { Location: `${targetSrv.baseUrl}/steal` });
    res.end();
  });

  try {
    await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', '1', async () => {
      await assert.rejects(
        guardedFetch(`${redirectSrv.baseUrl}/v1/models`, {
          headers: { Authorization: 'Bearer sk-should-not-follow' },
        }),
        err => err.code === 'URL_GUARD_REDIRECT'
      );
      assert.equal(targetHits, 0, '重定向目标服务不应收到任何请求');

      // refreshModelInfo 同样拒绝 3xx 重定向
      await assert.rejects(
        refreshModelInfo(redirectSrv.baseUrl, 'sk-should-not-follow'),
        err => err.code === 'URL_GUARD_REDIRECT'
      );
      assert.equal(targetHits, 0, 'refreshModelInfo 不应跟随重定向');
    });
  } finally {
    await redirectSrv.close();
    await targetSrv.close();
  }
});

test('全链路 fail-closed：未设 NOVEL_ALLOW_PRIVATE_BASE_URL=1 时，fetchChatCompletion / postChatJson / refreshModelInfo / getModel 均拒绝私网地址', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', undefined, async () => {
    const origFetch = global.fetch;
    let fetchCalls = 0;
    global.fetch = async () => {
      fetchCalls++;
      throw new Error('fetch must not be invoked for private base_url');
    };
    try {
      const privateBase = 'http://[::ffff:127.0.0.1]:11434/v1';

      await assert.rejects(
        fetchChatCompletion({ baseUrl: privateBase, apiKey: 'sk-secret', body: { model: 'm', messages: [] } }),
        err => err.code === 'URL_GUARD_BLOCKED'
      );

      await assert.rejects(
        postChatJson({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-secret', body: { model: 'm', messages: [] } }),
        err => err.code === 'URL_GUARD_BLOCKED'
      );

      await assert.rejects(
        refreshModelInfo('http://169.254.169.254/latest', 'sk-secret'),
        err => err.code === 'URL_GUARD_BLOCKED'
      );

      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'http://localhost.:11434/v1')");
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-secret')");
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'test-model')");
      await assert.rejects(
        getModel(),
        err => err.code === 'URL_GUARD_BLOCKED'
      );

      assert.equal(fetchCalls, 0, '任一入口在拦截前均不得发起真实 fetch');
    } finally {
      global.fetch = origFetch;
    }
  });

  // 显式开启 NOVEL_ALLOW_PRIVATE_BASE_URL=1 后，本地模型配置可正常构造
  await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', '1', async () => {
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'http://127.0.0.1:11434/v1')");
    const built = await getModel();
    assert.equal(built.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.ok(built.model);
  });
});

test('错误体脱敏：fetchChatCompletion 与 postChatJson 不泄漏上游原始错误体内容', async () => {
  await withEnv('NOVEL_ALLOW_PRIVATE_BASE_URL', '1', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 403,
      headers: { get: () => null },
      text: async () => 'INTERNAL_METADATA_SECRET=AKIAIOSFODNN7EXAMPLE',
    });
    try {
      await assert.rejects(
        fetchChatCompletion({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-test', body: { model: 'm', messages: [] } }),
        err => {
          assert.equal(err.status, 403);
          assert.ok(!err.message.includes('INTERNAL_METADATA_SECRET'), '不得回显原始响应体');
          assert.ok(!err.message.includes('AKIAIOSFODNN7EXAMPLE'), '不得回显敏感片段');
          return true;
        }
      );

      await assert.rejects(
        postChatJson({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-test', body: { model: 'm', messages: [] } }),
        err => {
          assert.equal(err.status, 403);
          assert.ok(!err.message.includes('INTERNAL_METADATA_SECRET'), '不得回显原始响应体');
          assert.ok(!err.message.includes('AKIAIOSFODNN7EXAMPLE'), '不得回显敏感片段');
          return true;
        }
      );
    } finally {
      global.fetch = origFetch;
    }
  });
});
