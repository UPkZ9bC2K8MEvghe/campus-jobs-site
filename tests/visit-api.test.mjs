import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost, onRequestGet, onRequestOptions } from '../functions/api/visit.js';

const URL_ = 'https://campus-jobs.pages.dev/api/visit';

function createDb() {
  const rows = new Map();
  return {
    prepare(sql) {
      const stmt = {
        params: [],
        bind(...args) { stmt.params = args; return stmt; },
        async run() {
          if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(sql)) return { meta: {} };
          if (/INSERT OR IGNORE/i.test(sql)) {
            const [site, id, firstSeen, day] = stmt.params;
            const key = `${site}|${id}`;
            if (rows.has(key)) return { meta: { changes: 0 } };
            rows.set(key, { firstSeen, day });
            return { meta: { changes: 1 } };
          }
          throw new Error(`unexpected sql: ${sql}`);
        },
        async first() {
          if (/SELECT COUNT/i.test(sql)) {
            const day = stmt.params[1];
            let total = 0;
            let today = 0;
            for (const r of rows.values()) { total += 1; if (r.day === day) today += 1; }
            return { total, today };
          }
          throw new Error(`unexpected sql: ${sql}`);
        },
      };
      return stmt;
    },
  };
}

function post({ origin = new URL(URL_).origin, ip = '10.0.0.1', body = { device: 'abcdefgh-12345678' } } = {}) {
  const headers = { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip };
  if (origin) headers.Origin = origin;
  return new Request(URL_, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('缺少 Origin 或跨源 POST 一律 403', async () => {
  const env = { VISITS_DB: createDb() };
  const noOrigin = await onRequestPost({ request: post({ origin: null, ip: '10.0.0.2' }), env });
  assert.equal(noOrigin.status, 403);
  const cross = await onRequestPost({ request: post({ origin: 'https://evil.example', ip: '10.0.0.3' }), env });
  assert.equal(cross.status, 403);
});

test('同源 POST 计数、同设备重复访问不重复计数，GET 返回总数', async () => {
  const env = { VISITS_DB: createDb() };
  const first = await onRequestPost({ request: post({ ip: '10.0.0.4' }), env });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { total: 1, today: 1, isNew: true });

  const again = await onRequestPost({ request: post({ ip: '10.0.0.4' }), env });
  assert.deepEqual(await again.json(), { total: 1, today: 1, isNew: false });

  const get = await onRequestGet({ request: new Request(URL_, { headers: { 'CF-Connecting-IP': '10.0.0.5' } }), env });
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), { total: 1, today: 1 });
});

test('请求体超过 1KB 返回 413', async () => {
  const env = { VISITS_DB: createDb() };
  const res = await onRequestPost({ request: post({ ip: '10.0.0.6', body: { device: 'x'.repeat(2000) } }), env });
  assert.equal(res.status, 413);
});

test('单 IP 每分钟超过 30 次触发 429', async () => {
  const env = { VISITS_DB: createDb() };
  let last;
  for (let i = 0; i < 31; i++) {
    last = await onRequestPost({ request: post({ ip: '10.0.0.99' }), env });
    if (i < 30) assert.equal(last.status, 200);
  }
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('Retry-After'), '60');
});

test('响应带安全头；内部错误不回显细节', async () => {
  const okEnv = { VISITS_DB: createDb() };
  const ok = await onRequestPost({ request: post({ ip: '10.0.0.7' }), env: okEnv });
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.match(ok.headers.get('Content-Security-Policy'), /default-src 'none'/);

  const brokenDb = { prepare() { throw new Error('boom-internal-secret'); } };
  const origError = console.error;
  console.error = () => {};
  try {
    const res = await onRequestPost({ request: post({ ip: '10.0.0.8' }), env: { VISITS_DB: brokenDb } });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes('boom-internal-secret'));
    assert.match(text, /服务暂不可用/);
  } finally {
    console.error = origError;
  }
});

test('OPTIONS 返回 204 与 Allow 头', async () => {
  const res = await onRequestOptions();
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Allow'), 'GET, POST, OPTIONS');
});
