// Host/Origin/Sec-Fetch-Site fail-closed 专项回归测试：
// 覆盖 WHATWG URL 严格解析、畸形/userinfo/前导冒号/非白名单 IPv6 Host 拒绝、
// 精确 host:port Origin 匹配（防止跨端口回环与空串误匹配）、NOVEL_ALLOWED_HOSTS 局域网放行，
// 以及状态变更请求的 Sec-Fetch-Site: cross-site 拦截。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen } = require('./helpers/http');
const {
  parseHostHeader,
  hostnameOf,
  isAllowedHost,
  isAllowedOrigin,
  isAllowedFetchSite,
} = require('../server/urlGuard');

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

function rawHttpRequest(port, { method = 'GET', path = '/api/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders,
      },
      res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = raw;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.once('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('parseHostHeader 与 hostnameOf：合法 Host 规范化，畸形/userinfo/空白/路径/前导冒号一律拒绝', () => {
  assert.deepEqual(parseHostHeader('localhost:3000'), {
    hostname: 'localhost',
    host: 'localhost:3000',
    port: '3000',
  });
  assert.deepEqual(parseHostHeader('LOCALHOST'), {
    hostname: 'localhost',
    host: 'localhost',
    port: '',
  });
  assert.deepEqual(parseHostHeader('127.0.0.1:3100'), {
    hostname: '127.0.0.1',
    host: '127.0.0.1:3100',
    port: '3100',
  });
  assert.deepEqual(parseHostHeader('[::1]:3100'), {
    hostname: '::1',
    host: '[::1]:3100',
    port: '3100',
  });
  assert.deepEqual(parseHostHeader('[0:0:0:0:0:0:0:1]:3100'), {
    hostname: '::1',
    host: '[::1]:3100',
    port: '3100',
  });
  assert.equal(hostnameOf('[::1]:3100'), '::1');
  assert.equal(hostnameOf('[2001:db8::1]:3000'), '2001:db8::1');

  const malformed = [
    '',
    '   ',
    ':3000',
    ':',
    'localhost:',
    '[::1]:',
    'evil.com@localhost:3000',
    '@localhost:3000',
    'user:pass@localhost:3000',
    'localhost:3000/api',
    'localhost/api',
    'localhost\\api',
    'localhost:3000?a=1',
    'localhost:3000#frag',
    'localhost 3000',
    ' localhost:3000',
    'localhost:3000 ',
    'localhost:abc',
    'localhost:99999',
    'localhost:3000:4000',
    '::1',
    '2001:db8::1',
    null,
    undefined,
  ];
  for (const bad of malformed) {
    assert.equal(parseHostHeader(bad), null, `parseHostHeader(${JSON.stringify(bad)}) 应返回 null`);
    assert.equal(hostnameOf(bad), '', `hostnameOf(${JSON.stringify(bad)}) 应返回空串`);
  }
});

test('isAllowedHost：fail-closed 拒绝空串、前导冒号、userinfo、未授权 IPv6 带端口；放行本机、缺失 Host 与白名单', () => {
  withEnv('NOVEL_ALLOWED_HOSTS', undefined, () => {
    // 合法本机与省略 Host（curl/测试）
    assert.equal(isAllowedHost(undefined), true);
    assert.equal(isAllowedHost(null), true);
    assert.equal(isAllowedHost('localhost'), true);
    assert.equal(isAllowedHost('localhost:3000'), true);
    assert.equal(isAllowedHost('127.0.0.1'), true);
    assert.equal(isAllowedHost('127.0.0.1:3100'), true);
    assert.equal(isAllowedHost('[::1]'), true);
    assert.equal(isAllowedHost('[::1]:3100'), true);
    assert.equal(isAllowedHost('[0:0:0:0:0:0:0:1]:3100'), true);

    // 畸形与绕过载荷一律 fail-closed 拒绝
    const rejected = [
      '',
      '   ',
      ':3000',
      'localhost:',
      'evil.example@localhost:3000',
      '@localhost',
      'localhost:3000/path',
      'localhost:3000?x=1',
      'localhost 3000',
      '::1',
      '[::2]:3000',
      '[2001:db8::1]:3000',
      '[::ffff:127.0.0.1]:3000',
      'evil.example.com',
      'evil.example.com:3000',
      'localhost.:3000',
      'mybox.local:3000',
      'svc.internal:3000',
    ];
    for (const h of rejected) {
      assert.equal(isAllowedHost(h), false, `isAllowedHost(${JSON.stringify(h)}) 应被拒绝`);
    }
  });

  // NOVEL_ALLOWED_HOSTS 局域网与显式 IPv6 白名单仍受支持
  withEnv('NOVEL_ALLOWED_HOSTS', 'writer.lan, [2001:0db8::1], macbook.local', () => {
    assert.equal(isAllowedHost('writer.lan:3000'), true);
    assert.equal(isAllowedHost('WRITER.LAN:3000'), true);
    assert.equal(isAllowedHost('[2001:db8::1]:3000'), true);
    assert.equal(isAllowedHost('macbook.local:3000'), true);
    assert.equal(isAllowedHost('[2001:db8::2]:3000'), false);
    assert.equal(isAllowedHost('evil.com@writer.lan:3000'), false);
  });
});

test('isAllowedOrigin：精确校验 host:port，拒绝跨端口回环、未授权/不匹配 IPv6 及畸形 Origin', () => {
  withEnv('NOVEL_ALLOWED_HOSTS', undefined, () => {
    // 非浏览器客户端无 Origin 放行
    assert.equal(isAllowedOrigin(undefined, '127.0.0.1:3000'), true);
    assert.equal(isAllowedOrigin(null, 'localhost:3000'), true);

    // 同源精确匹配放行（含默认端口归一化）
    assert.equal(isAllowedOrigin('http://localhost:3000', 'localhost:3000'), true);
    assert.equal(isAllowedOrigin('https://localhost:3000', 'localhost:3000'), true);
    assert.equal(isAllowedOrigin('http://127.0.0.1:3100', '127.0.0.1:3100'), true);
    assert.equal(isAllowedOrigin('http://[::1]:3100', '[::1]:3100'), true);
    assert.equal(isAllowedOrigin('http://localhost', 'localhost'), true);
    assert.equal(isAllowedOrigin('http://localhost', 'localhost:80'), true);
    assert.equal(isAllowedOrigin('https://localhost', 'localhost:443'), true);

    // 跨端口、跨主机回环必须拒绝
    assert.equal(isAllowedOrigin('http://localhost:9999', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('http://127.0.0.1:9999', '127.0.0.1:3000'), false);
    assert.equal(isAllowedOrigin('http://[::1]:9999', '[::1]:3000'), false);
    assert.equal(isAllowedOrigin('http://localhost:3000', '127.0.0.1:3000'), false);
    assert.equal(isAllowedOrigin('http://localhost:80', 'localhost:3000'), false);

    // IPv6 带端口不匹配或未授权绝不可因空串相等而放行
    assert.equal(isAllowedOrigin('http://[::2]:3000', '[::3]:3000'), false);
    assert.equal(isAllowedOrigin('http://[::2]:3000', '[::2]:3000'), false);
    assert.equal(isAllowedOrigin('http://[2001:db8::1]:3000', '[2001:db8::2]:3000'), false);
    assert.equal(isAllowedOrigin('http://[2001:db8::1]:3000', '[2001:db8::1]:3000'), false);

    // 畸形/空/非 http(s)/缺少 Host 一律 fail-closed
    assert.equal(isAllowedOrigin('', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('null', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('file://localhost', 'localhost'), false);
    assert.equal(isAllowedOrigin('http://localhost:3000/path', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('http://localhost:3000/', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('http://evil@localhost:3000', 'localhost:3000'), false);
    assert.equal(isAllowedOrigin('http://localhost:3000', undefined), false);
    assert.equal(isAllowedOrigin('http://localhost:3000', ''), false);
    assert.equal(isAllowedOrigin('http://localhost:3000', ':3000'), false);
    assert.equal(isAllowedOrigin('http://evil.example:3000', 'evil.example:3000'), false);
  });

  // NOVEL_ALLOWED_HOSTS 局域网同源放行，跨端口仍拒绝
  withEnv('NOVEL_ALLOWED_HOSTS', 'writer.lan, [2001:db8::1]', () => {
    assert.equal(isAllowedOrigin('https://writer.lan', 'writer.lan:443'), true);
    assert.equal(isAllowedOrigin('http://writer.lan:3000', 'writer.lan:3000'), true);
    assert.equal(isAllowedOrigin('http://writer.lan:9999', 'writer.lan:3000'), false);
    assert.equal(isAllowedOrigin('http://[2001:db8::1]:3000', '[2001:db8::1]:3000'), true);
    assert.equal(isAllowedOrigin('http://[2001:db8::1]:9999', '[2001:db8::1]:3000'), false);
  });
});

test('isAllowedFetchSite：状态变更请求拒绝 cross-site，只读请求与非浏览器请求放行', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'put']) {
    assert.equal(isAllowedFetchSite(method, 'cross-site'), false, `${method} + cross-site 应拒绝`);
    assert.equal(isAllowedFetchSite(method, 'Cross-Site'), false, `${method} + Cross-Site 应拒绝`);
    assert.equal(isAllowedFetchSite(method, 'same-origin'), true, `${method} + same-origin 应放行`);
    assert.equal(isAllowedFetchSite(method, 'same-site'), true, `${method} + same-site 应放行`);
    assert.equal(isAllowedFetchSite(method, 'none'), true, `${method} + none 应放行`);
    assert.equal(isAllowedFetchSite(method, undefined), true, `${method} 省略 Sec-Fetch-Site 应放行`);
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(isAllowedFetchSite(method, 'cross-site'), true, `${method} 顶层导航 cross-site 应放行`);
  }
});

test('Express 中间件集成：畸形 Host、跨端口 Origin、Sec-Fetch-Site: cross-site 均返回 403，合法请求放行', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const srv = await listen(createApp());
  t.after(async () => {
    await srv.close();
    cleanup(location);
  });

  const { port } = new URL(srv.baseUrl);
  const validHost = `127.0.0.1:${port}`;
  const otherPort = Number(port) === 9999 ? 9998 : 9999;

  // 1. 畸形 / userinfo / 前导冒号 / 非白名单 IPv6 Host → 403
  for (const badHost of [
    ':3000',
    'evil.example@127.0.0.1:3000',
    '[2001:db8::1]:3000',
    '[::2]:3000',
    'evil.example.com:3000',
  ]) {
    const res = await rawHttpRequest(port, {
      method: 'GET',
      path: '/api/health',
      headers: { Host: badHost },
    });
    assert.equal(res.status, 403, `Host=${badHost} 应返回 403`);
  }

  // 2. 跨端口本地 Origin → 403
  const crossPortOrigin = await rawHttpRequest(port, {
    method: 'GET',
    path: '/api/settings',
    headers: {
      Host: validHost,
      Origin: `http://127.0.0.1:${otherPort}`,
    },
  });
  assert.equal(crossPortOrigin.status, 403, '跨端口 Origin 应返回 403');

  // 3. 不匹配 IPv6 带端口 Origin 与 Host → 403
  const mismatchedIpv6 = await rawHttpRequest(port, {
    method: 'GET',
    path: '/api/settings',
    headers: {
      Host: `[::1]:${port}`,
      Origin: `http://[::1]:${otherPort}`,
    },
  });
  assert.equal(mismatchedIpv6.status, 403, 'IPv6 跨端口 Origin 应返回 403');

  // 4. Sec-Fetch-Site: cross-site 状态变更请求（POST/PUT/PATCH/DELETE）→ 403
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await rawHttpRequest(port, {
      method,
      path: '/api/settings',
      headers: {
        Host: validHost,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: { model: 'should-not-apply' },
    });
    assert.equal(res.status, 403, `${method} + Sec-Fetch-Site: cross-site 应返回 403`);
  }

  // 5. GET + Sec-Fetch-Site: cross-site（无 Origin，如外部链接打开页面）→ 200
  const crossSiteGet = await rawHttpRequest(port, {
    method: 'GET',
    path: '/api/health',
    headers: {
      Host: validHost,
      'Sec-Fetch-Site': 'cross-site',
    },
  });
  assert.equal(crossSiteGet.status, 200, 'GET + Sec-Fetch-Site: cross-site 应放行');

  // 6. 合法同源浏览器请求（匹配 Host/Origin + Sec-Fetch-Site: same-origin）→ 201
  const sameOriginBrowser = await rawHttpRequest(port, {
    method: 'POST',
    path: '/api/books',
    headers: {
      Host: validHost,
      Origin: `http://${validHost}`,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: { title: '同源测试书' },
  });
  assert.equal(sameOriginBrowser.status, 201, '同源浏览器 POST 应返回 201');

  // 7. 合法非浏览器请求（curl 风格：省略 Origin 与 Sec-Fetch-Site）→ 201
  const curlLike = await rawHttpRequest(port, {
    method: 'POST',
    path: '/api/books',
    headers: { Host: validHost },
    body: { title: '非浏览器测试书' },
  });
  assert.equal(curlLike.status, 201, '省略 Origin 与 Sec-Fetch-Site 的合法请求应返回 201');

  // 8. NOVEL_ALLOWED_HOSTS 局域网同源请求 → 200
  await withEnv('NOVEL_ALLOWED_HOSTS', 'writer.lan', async () => {
    const lanHost = `writer.lan:${port}`;
    const lanOk = await rawHttpRequest(port, {
      method: 'GET',
      path: '/api/health',
      headers: {
        Host: lanHost,
        Origin: `http://${lanHost}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(lanOk.status, 200, 'NOVEL_ALLOWED_HOSTS 同源请求应返回 200');
  });
});
