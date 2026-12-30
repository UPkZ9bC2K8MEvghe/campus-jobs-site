// 访问量统计（Cloudflare Pages Functions + D1）
// 规则：同一 IP + 同一台设备（浏览器本地生成的设备 ID）只计 1 次，永久去重。
// 只保存 SHA-256 哈希，不保存原始 IP。
// 防滥用：仅接受同源 POST、请求体 ≤1KB、单 IP 内存滑动窗口限速、错误不回显内部信息；
// 真正的兜底限速靠 Cloudflare WAF 限速规则（见 重要信息/2026-12-29-安全加固与反爬防护记录.md）。
// 需要在 Cloudflare Pages 项目里绑定 D1 数据库，变量名 VISITS_DB（见 重要信息/访问量统计说明.md）。

// 共享 D1 库 site-stats：多站共用一个 database_id，用 site 列做隔离。
const SITE = 'campus-jobs';

const SCHEMA = `CREATE TABLE IF NOT EXISTS visitors (
  site TEXT NOT NULL,
  id TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (site, id)
) WITHOUT ROWID`;

const MAX_BODY_BYTES = 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30; // 每 IP 每分钟 30 次（GET/POST 合计，isolate 进程内尽力而为）
const rateBuckets = new Map();

// Functions 响应不经过 _headers，安全头必须自己带
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra },
});

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 按北京时间计算日期
const cnDay = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(SCHEMA).run();
  // 兼容旧表（此前只有 id / first_seen / day 三列）：幂等补 site 列，已有该列时忽略报错
  try { await db.prepare("ALTER TABLE visitors ADD COLUMN site TEXT NOT NULL DEFAULT 'campus-jobs'").run(); } catch { /* 列已存在 */ }
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_visitors_site_day ON visitors(site, day)').run();
  schemaReady = true;
}

async function totals(db, day) {
  const row = await db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN day = ?2 THEN 1 ELSE 0 END) AS today FROM visitors WHERE site = ?1').bind(SITE, day).first();
  return { total: row?.total || 0, today: row?.today || 0 };
}

function allowRequest(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  let hit = rateBuckets.get(key);
  if (!hit) { hit = []; rateBuckets.set(key, hit); }
  while (hit.length && now - hit[0] > RATE_WINDOW_MS) hit.shift();
  if (hit.length >= RATE_MAX) return false;
  hit.push(now);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] > RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return true;
}

function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  try { return new URL(origin).origin === url.origin; } catch { return false; }
}

const clientIp = (request) => request.headers.get('CF-Connecting-IP') || '';
const unavailable = () => json({ error: '服务暂不可用，请稍后重试' }, 500);
const tooMany = () => json({ error: '请求过于频繁，请稍后再试' }, 429, { 'Retry-After': '60' });

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS', ...SECURITY_HEADERS } });
}

export async function onRequestPost({ request, env }) {
  const db = env.VISITS_DB;
  if (!db) return json({ error: '服务未配置' }, 503);
  const url = new URL(request.url);
  // 页面同源 fetch 的 POST 必带 Origin；缺 Origin 或跨源一律拒绝，挡住脚本直刷
  if (!sameOrigin(request, url)) return json({ error: '仅接受同源请求' }, 403);
  const ip = clientIp(request);
  if (!allowRequest(ip)) return tooMany();
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return json({ error: '请求体过大' }, 413);
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: '请求体过大' }, 413);
    let device = '';
    try { device = String(JSON.parse(raw)?.device || '').slice(0, 64); } catch { /* 非法 JSON 按无设备处理 */ }
    if (!/^[a-z0-9-]{8,64}$/i.test(device)) device = 'nodevice';
    await ensureSchema(db);
    const salt = env.VISIT_SALT || 'campus-jobs';
    const id = await sha256(`${salt}|${ip}|${device}`);
    const day = cnDay();
    const res = await db.prepare('INSERT OR IGNORE INTO visitors (site, id, first_seen, day) VALUES (?1, ?2, ?3, ?4)')
      .bind(SITE, id, new Date().toISOString(), day).run();
    const t = await totals(db, day);
    return json({ ...t, isNew: (res.meta?.changes || 0) > 0 });
  } catch (e) {
    console.error('[api/visit]', e?.message || e);
    return unavailable();
  }
}

export async function onRequestGet({ request, env }) {
  const db = env.VISITS_DB;
  if (!db) return json({ error: '服务未配置' }, 503);
  if (!allowRequest(clientIp(request))) return tooMany();
  try {
    await ensureSchema(db);
    return json(await totals(db, cnDay()));
  } catch (e) {
    console.error('[api/visit]', e?.message || e);
    return unavailable();
  }
}
