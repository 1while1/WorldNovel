// A6（第二轮重审查）：SSRF + 密钥外带防护。
//
// 攻击链（报告 §5-1）：本应用无鉴权，任何能改 base_url 的来源（本机恶意进程 / 浏览器
// DNS rebinding）都能让服务端携带 `Authorization: Bearer <真key>` 去请求任意 URL
//（PUT /api/settings 后的 scheduleRefresh 与 /api/settings/test 均会外带）。
// 本模块提供两道闸：
//   1. base_url 出网校验：只允许公网 http(s) 地址，拒绝回环/私网/链路本地段
//      （测试与本地开发可用 NOVEL_ALLOW_PRIVATE_BASE_URL=1 显式放行）；
//   2. 请求来源校验：浏览器发起的请求必带 Origin/Host，二者必须指向本机，
//      堵住 DNS rebinding 把恶意域名解析到 127.0.0.1 的路径。
const net = require('node:net');
const dns = require('node:dns');
const { Agent } = require('undici');

const DEFAULT_ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function allowPrivateOverride() {
  return process.env.NOVEL_ALLOW_PRIVATE_BASE_URL === '1';
}

function makeGuardError(message, code = 'URL_GUARD_BLOCKED') {
  const err = new Error(message);
  err.code = code;
  err.__urlGuardBlocked = true;
  return err;
}

function normalizeHost(hostname) {
  if (!hostname) return '';
  return String(hostname).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

// IPv4 非公网段校验（RFC 1918 / 回环 / 链路本地 / CGNAT / 文档 / 组播 / 保留段）
function isPrivateIpv4Octets(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;                     // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;                     // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true;                               // 169.254.0.0/16 链路本地 / 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;                      // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;         // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true;                               // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;                  // 198.18.0.0/15 基准测试
  if (a === 198 && b === 51 && c === 100) return true;                   // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;                    // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true;                                             // 224.0.0.0/4 组播 + 240.0.0.0/4 保留/广播
  return false;
}

// 解析合法 IPv6 字符串（已由 net.isIP === 6 确认）为 8 个 16-bit 整数
function parseIpv6Groups(ip) {
  let addr = ip;
  // 兼容尾部嵌入点分 IPv4（如 ::ffff:127.0.0.1、64:ff9b::169.254.169.254）
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const ipv4Part = addr.slice(lastColon + 1);
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }
  if (groups.length !== 8) return null;
  const nums = groups.map(g => parseInt(g, 16));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

function isPrivateIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true; // 解析异常按 fail-closed 拒绝
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;

  // ::/128 未指定、::1/128 回环、以及已弃用的 ::/96 IPv4 兼容段
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6（点分与十六进制均已统一为 g6/g7）
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff);
  }

  // ::ffff:0:0:0/96 IPv4-translated
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff);
  }

  // 64:ff9b::/96 (NAT64 Well-Known Prefix) 与 64:ff9b:1::/48 (Local-Use NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;

  // 100::/64 Discard-Only (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // 2001:db8::/32 文档保留段
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  // 2002::/16 (6to4)：提取嵌入 IPv4
  if (g0 === 0x2002) {
    return isPrivateIpv4Octets((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff);
  }

  // fc00::/7 Unique Local Address (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 链路本地（含 fe80..febf，如 fe90::1）与已弃用 fec0::/10 站点本地
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 组播
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

// 校验 IP 字面量（IPv4 或 IPv6）是否属于非公网段
function isPrivateIp(ip) {
  if (!ip) return true;
  const cleaned = normalizeHost(ip).replace(/%.*$/, '');
  const version = net.isIP(cleaned);
  if (version === 4) {
    const [a, b, c] = cleaned.split('.').map(Number);
    return isPrivateIpv4Octets(a, b, c);
  }
  if (version === 6) {
    return isPrivateIpv6(cleaned);
  }
  return true; // 非合法 IP 按 fail-closed 处理
}

// 主机名是否属于回环/私网/链路本地等“非公网”段（IPv4 / IPv6 / localhost 与内网后缀）
function isPrivateHostname(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
  const stripped = host.replace(/%.*$/, '');
  if (net.isIP(stripped) !== 0) return isPrivateIp(stripped);
  return false;
}

// 校验 base_url：仅允许 http(s) 且主机为公网地址。违规抛错（消息可直接回给前端）。
function assertPublicBaseUrl(url, { label = 'base_url' } = {}) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    throw makeGuardError(`${label} 不是合法 URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeGuardError(`${label} 只允许 http/https 协议`);
  }
  if (isPrivateHostname(parsed.hostname) && !allowPrivateOverride()) {
    throw makeGuardError(
      `${label} 指向回环/私网地址（${parsed.hostname}），已拒绝：服务端会携带 API Key 请求该地址，` +
      '可能造成密钥外带。如为本地测试，请设环境变量 NOVEL_ALLOW_PRIVATE_BASE_URL=1 后重启。'
    );
  }
  return parsed;
}

// DNS 解析并校验全部返回 IP 为公网地址（防 DNS rebinding 与私网 A/AAAA 记录）
async function resolvePublicAddresses(url, { label = 'base_url', lookup = dns.promises.lookup } = {}) {
  const parsed = assertPublicBaseUrl(url, { label });
  if (allowPrivateOverride()) {
    return { parsed, addresses: null };
  }
  const host = normalizeHost(parsed.hostname);
  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    return { parsed, addresses: [{ address: host, family: ipVersion }] };
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const e = makeGuardError(`${label} 无法解析目标主机（${parsed.hostname}）`);
    e.cause = err;
    throw e;
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw makeGuardError(`${label} 无法解析目标主机（${parsed.hostname}）`);
  }
  const addresses = [];
  for (const rec of records) {
    const addr = rec && rec.address ? String(rec.address) : '';
    const family = (rec && rec.family) || net.isIP(addr);
    if (!addr || !family || isPrivateIp(addr)) {
      throw makeGuardError(
        `${label} 解析到回环/私网地址（${parsed.hostname}），已拒绝：服务端会携带 API Key 请求该地址，` +
        '可能造成密钥外带。如为本地测试，请设环境变量 NOVEL_ALLOW_PRIVATE_BASE_URL=1 后重启。'
      );
    }
    addresses.push({ address: addr, family });
  }
  return { parsed, addresses };
}

// 创建绑定已校验 IP 的 undici Agent：仅覆盖底层 lookup，完整保留原始 Host 头、TLS SNI 与证书主机名校验
function createPinnedDispatcher(expectedHost, addresses) {
  const normalizedExpected = normalizeHost(expectedHost);
  return new Agent({
    connect: {
      lookup(hostname, opts, cb) {
        if (typeof opts === 'function') {
          cb = opts;
          opts = {};
        }
        const reqHost = normalizeHost(hostname);
        if (reqHost !== normalizedExpected) {
          return cb(makeGuardError(`连接目标主机不匹配（期望 ${normalizedExpected}，实际 ${reqHost}）`));
        }
        if (opts && opts.all) {
          return cb(null, addresses.map(a => ({ address: a.address, family: a.family })));
        }
        const wantedFamily = opts && opts.family;
        const picked = (wantedFamily ? addresses.find(a => a.family === wantedFamily) : null) || addresses[0];
        return cb(null, picked.address, picked.family);
      },
    },
  });
}

function isRedirectFetchError(err) {
  if (!err || typeof err !== 'object') return false;
  const msg = String(err.message || '');
  const causeMsg = err.cause ? String(err.cause.message || err.cause) : '';
  return /redirect/i.test(msg) || /redirect/i.test(causeMsg);
}

// 共享安全出网 fetch：DNS 解析校验 + 连接期 IP 固定 + 强制 redirect: 'error'
async function guardedFetch(url, init = {}, { label = 'base_url', lookup, fetchImpl } = {}) {
  const urlStr = typeof url === 'string'
    ? url
    : (url instanceof URL ? url.toString() : (url && url.url ? url.url : String(url)));
  const { parsed, addresses } = await resolvePublicAddresses(urlStr, {
    label,
    ...(lookup ? { lookup } : {}),
  });
  const dispatcher = addresses ? createPinnedDispatcher(parsed.hostname, addresses) : undefined;
  const fetchFn = fetchImpl || globalThis.fetch;
  const fetchInit = {
    ...init,
    redirect: 'error',
  };
  if (dispatcher) fetchInit.dispatcher = dispatcher;
  try {
    const res = await fetchFn(url, fetchInit);
    if (dispatcher) dispatcher.close().catch(() => {});
    return res;
  } catch (err) {
    if (dispatcher) dispatcher.close().catch(() => {});
    if (isRedirectFetchError(err)) {
      const redirectErr = makeGuardError(
        `${label} 返回了重定向响应，已拒绝（禁止自动跟随重定向以防 SSRF 与密钥外带）`,
        'URL_GUARD_REDIRECT'
      );
      redirectErr.cause = err;
      throw redirectErr;
    }
    throw err;
  }
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const INVALID_HOST_CHARS_RE = /[\s@/\\?#\u0000-\u001f\u007f]/;

// 严格解析 Host 头（RFC 9110 uri-host [ ":" port ]），借助 WHATWG URL 校验并拒绝
// 空白、@ userinfo、路径/查询/片段字符、控制字符、前导或尾随冒号与空主机名。
function parseHostHeader(hostHeader, protocol = 'http:') {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return null;
  if (INVALID_HOST_CHARS_RE.test(hostHeader)) return null;
  if (hostHeader.startsWith(':') || hostHeader.endsWith(':')) return null;
  const scheme = protocol === 'https:' ? 'https:' : 'http:';
  try {
    const parsed = new URL(`${scheme}//${hostHeader}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      !parsed.hostname
    ) {
      return null;
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!hostname) return null;
    return {
      hostname,
      host: parsed.host,
      port: parsed.port,
    };
  } catch {
    return null;
  }
}

// 从 Host 头提取规范化主机名（剥离端口与 IPv6 方括号）；非法值返回空串
function hostnameOf(hostHeader) {
  const parsed = parseHostHeader(hostHeader);
  return parsed ? parsed.hostname : '';
}

function extraAllowedHosts() {
  const result = new Set();
  for (const raw of String(process.env.NOVEL_ALLOWED_HOSTS || '').split(',')) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    const stripped = trimmed.replace(/^\[|\]$/g, '');
    if (!stripped) continue;
    if (net.isIP(stripped) === 6) {
      try {
        const canonical = new URL(`http://[${stripped}]`).hostname.replace(/^\[|\]$/g, '');
        if (canonical) result.add(canonical);
      } catch {
        // 忽略非法 IPv6 白名单项
      }
      continue;
    }
    result.add(stripped);
  }
  return result;
}

function isHostnameAllowed(hostname) {
  if (!hostname) return false;
  if (DEFAULT_ALLOWED_HOSTNAMES.has(hostname)) return true;
  return extraAllowedHosts().has(hostname);
}

// Host 头校验（DNS rebinding 防线，fail-closed）：
// 未携带 Host（非浏览器客户端）放行；只要携带了 Host，必须合法解析且命中本机或 NOVEL_ALLOWED_HOSTS 白名单
function isAllowedHost(hostHeader) {
  if (hostHeader === undefined || hostHeader === null) return true;
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  return isHostnameAllowed(parsed.hostname);
}

// Origin 头校验（fail-closed）：
// 非浏览器请求（未携带 Origin）放行；只要携带了 Origin，必须为合法 http(s) 源、
// 且解析后的 host:port 与当前受信任的请求 Host 头完全一致（防止跨端口/跨源与空串误匹配）
function isAllowedOrigin(originHeader, hostHeader) {
  if (originHeader === undefined || originHeader === null) return true;
  if (typeof originHeader !== 'string' || originHeader.length === 0) return false;
  if (originHeader === 'null') return false; // sandboxed iframe / file:// —— 一律拒绝
  if (/[\s\u0000-\u001f\u007f]/.test(originHeader)) return false;
  if (originHeader.endsWith('/') || originHeader.endsWith(':')) return false;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
  if (!parsedOrigin.origin || parsedOrigin.origin === 'null') return false;
  if (
    parsedOrigin.username ||
    parsedOrigin.password ||
    parsedOrigin.pathname !== '/' ||
    parsedOrigin.search ||
    parsedOrigin.hash
  ) {
    return false;
  }
  const originHostname = parsedOrigin.hostname.replace(/^\[|\]$/g, '');
  if (!originHostname) return false;

  const parsedHost = parseHostHeader(hostHeader, parsedOrigin.protocol);
  if (!parsedHost) return false;
  if (!isHostnameAllowed(parsedHost.hostname)) return false;

  return parsedOrigin.host === parsedHost.host && originHostname === parsedHost.hostname;
}

// Sec-Fetch-Site 校验：对状态变更请求（POST/PUT/PATCH/DELETE）拒绝 cross-site；
// 非浏览器客户端省略该头时放行
function isAllowedFetchSite(method, secFetchSiteHeader) {
  if (!STATE_CHANGING_METHODS.has(String(method || '').toUpperCase())) return true;
  if (secFetchSiteHeader === undefined || secFetchSiteHeader === null) return true;
  const values = Array.isArray(secFetchSiteHeader)
    ? secFetchSiteHeader
    : String(secFetchSiteHeader).split(',');
  for (const val of values) {
    if (String(val).trim().toLowerCase() === 'cross-site') return false;
  }
  return true;
}

// 解析 URL 的 origin（协议 + 主机 + 端口）；空值或非法 URL 返回 null
function parseUrlOrigin(url) {
  const text = String(url == null ? '' : url).trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

// 判断 base_url 的 origin（scheme/host/port）是否发生变化：
// - 新地址非空时：若旧地址为空/非法、新地址非法或两者 origin 不同，一律视为变化（保守清空旧 key）；
//   同 origin 仅路径变化返回 false。
// - 新地址为空时：若提供了回落地址（如 DEFAULT_BASE_URL）且旧地址有合法 origin，则与回落地址比对。
function hasBaseUrlOriginChanged(previousUrl, nextUrl, fallbackNextUrl) {
  const nextText = String(nextUrl == null ? '' : nextUrl).trim();
  const prevOrigin = parseUrlOrigin(previousUrl);
  if (!nextText) {
    if (!prevOrigin) return false;
    const fallbackOrigin = parseUrlOrigin(fallbackNextUrl);
    if (!fallbackOrigin) return false;
    return prevOrigin !== fallbackOrigin;
  }
  const nextOrigin = parseUrlOrigin(nextText);
  if (!prevOrigin || !nextOrigin) return true;
  return prevOrigin !== nextOrigin;
}

module.exports = {
  isPrivateIp,
  isPrivateHostname,
  assertPublicBaseUrl,
  resolvePublicAddresses,
  createPinnedDispatcher,
  guardedFetch,
  isAllowedHost,
  isAllowedOrigin,
  isAllowedFetchSite,
  parseHostHeader,
  hostnameOf,
  parseUrlOrigin,
  hasBaseUrlOriginChanged,
};
