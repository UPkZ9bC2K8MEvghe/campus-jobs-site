// ATS 新源发现脚本：从已落库的详情分片里挖企业官方投递链接，
// 把北森（*.zhiye.com）与 Moka（app.mokahr.com/campus-recruitment/...）入口抽成候选，
// 与在册表 data/ats-companies.json 去重后逐个探活，确认有岗位再并入。
//
// 用法：
//   node scripts/discover-ats.mjs                  离线盘点（不联网，只打印统计）
//   node scripts/discover-ats.mjs --probe          联网探活候选，输出 data/ats-discovery.json
//   node scripts/discover-ats.mjs --probe --write  探活并把可用候选并入 ats-companies.json
//
// 说明：
//   - 飞书招聘（*.jobs.feishu.cn）尚无抓取适配器，只统计不纳入；
//   - 北森探活直接打正式抓取用的 /api/Jobad/GetJobAdPageList，口径与 fetch-official 一致；
//   - Moka 探活只请求门户页（不启浏览器）：3xx 重定向 = 门户有效，200 +「页面不存在」= 失效。
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeRows } from './export-data.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const ATS_FILE = path.join(DATA_DIR, 'ats-companies.json');
const REPORT_FILE = path.join(DATA_DIR, 'ats-discovery.json');
const PROBE = process.argv.includes('--probe');
const WRITE = process.argv.includes('--write');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const PROBE_TIMEOUT_MS = 12000;
const PROBE_CONCURRENCY = 12;

// 北森平台自用域名，不是企业门户
const ZHIYE_BAD_HOSTS = new Set([
  'www.zhiye.com', 'beisen.zhiye.com', 'campus.zhiye.com', 'app.zhiye.com',
  'm.zhiye.com', 'api.zhiye.com', 'static.zhiye.com', 'cdn.zhiye.com',
]);

async function readJSON(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (fallback !== undefined) return fallback;
    throw e;
  }
}

const mapLimit = async (list, limit, fn) => {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 链接归类 ---------- */

/** 北森：https://{host}/campus/jobs；移动端 {host}.m.zhiye.com 归一为桌面端 host */
function zhiyeHostOf(rawHost) {
  let host = String(rawHost || '').toLowerCase();
  if (!/\.zhiye\.com$/.test(host)) return null;
  host = host.replace(/\.m\.zhiye\.com$/, '.zhiye.com');
  if (ZHIYE_BAD_HOSTS.has(host)) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.zhiye\.com$/.test(host)) return null;
  return host;
}

/** Moka 校招门户：/campus-recruitment/{org}/{id}（旧式 /campus_apply/... 归一为 campus-recruitment） */
function mokaPortalOf(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (!/^app(-tc)?\.mokahr\.com$/.test(host)) return null;
  const m = /\/(?:campus_apply|campus-recruitment)\/([A-Za-z0-9_-]+)\/(\d+)/.exec(u.pathname);
  if (!m) return null;
  return { host, org: m[1], id: m[2], url: `https://${host}/campus-recruitment/${m[1]}/${m[2]}` };
}

/* ---------- 候选聚合 ---------- */

const bump = (map, key) => { if (key) map.set(key, (map.get(key) || 0) + 1); };
const modeOf = (map) => {
  let best = '', n = 0;
  for (const [k, v] of map) if (v > n) { best = k; n = v; }
  return best;
};

function newCandidate(base) {
  return { ...base, refs: 0, companyVotes: new Map(), ownershipVotes: new Map(), industryVotes: new Map() };
}

function addEvidence(cand, company, row) {
  cand.refs++;
  bump(cand.companyVotes, company);
  if (row) {
    bump(cand.ownershipVotes, row.ownership);
    bump(cand.industryVotes, (row.industries || [])[0]);
  }
}

const companyKey = (s) => String(s || '')
  .replace(/\s+/g, '')
  .replace(/[（(][^（()）]*[)）]/g, '')
  .replace(/(股份有限公司|有限责任公司|有限公司)$/, '')
  .toLowerCase();

/** 从投票里定企业名与元数据：票数多的优先，同票取名字短的 */
function finalizeCandidate(cand) {
  const votes = [...cand.companyVotes.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]));
  const company = votes[0]?.[0] || '';
  return {
    ...cand,
    company,
    companyVariants: votes.length,
    ownership: modeOf(cand.ownershipVotes) || '其他',
    industries: [modeOf(cand.industryVotes) || '其他'],
  };
}

/* ---------- 主流程 ---------- */

const existing = await readJSON(ATS_FILE, []);
if (!Array.isArray(existing)) throw new Error('ats-companies.json 格式异常');

const exZhiyeHosts = new Set();
const exMokaPortals = new Set();
const exMokaOrgs = new Set(); // 旧式无 id 的 Moka 在册 URL（如 .../campus-recruitment/kehua）按 org 去重
const exCompanies = new Set();
for (const c of existing) {
  if (c.host) exZhiyeHosts.add(String(c.host).toLowerCase());
  if (c.ats === 'moka' && c.url) {
    const p = mokaPortalOf(c.url);
    if (p) exMokaPortals.add(`${p.org}/${p.id}`);
    const m = /\/(?:campus_apply|campus-recruitment)\/([A-Za-z0-9_-]+)/.exec(c.url);
    if (m) exMokaOrgs.add(m[1].toLowerCase());
  }
  if (c.company) exCompanies.add(companyKey(c.company));
}

const rows = [];
for (const f of ['jobs.json', 'internships.json']) {
  const payload = await readJSON(path.join(DATA_DIR, f), null);
  if (payload) rows.push(...decodeRows(payload));
}
const rowById = new Map(rows.map((r) => [r.id, r]));

const zhiyeCands = new Map();
const mokaCands = new Map();
let feishuRefs = 0;
const otherHosts = new Map();

function seeUrl(rawUrl, company, row) {
  let u;
  try { u = new URL(rawUrl); } catch { return; }
  const host = u.hostname.toLowerCase();
  if (/(^|\.)feishu\.cn$/.test(host)) { feishuRefs++; return; }
  if (/\.zhiye\.com$/.test(host)) {
    const h = zhiyeHostOf(host);
    if (!h) return;
    if (!zhiyeCands.has(h)) zhiyeCands.set(h, newCandidate({ ats: 'beisen', host: h, url: `https://${h}/campus/jobs`, key: h }));
    addEvidence(zhiyeCands.get(h), company, row);
    return;
  }
  if (/mokahr\.com$/.test(host)) {
    const p = mokaPortalOf(rawUrl);
    if (!p) return;
    const k = `${p.org}/${p.id}`;
    if (!mokaCands.has(k)) mokaCands.set(k, newCandidate({ ats: 'moka', host: p.host, org: p.org, id: p.id, url: p.url, key: k }));
    addEvidence(mokaCands.get(k), company, row);
    return;
  }
  otherHosts.set(host, (otherHosts.get(host) || 0) + 1);
}

const detailFiles = (await readdir(DATA_DIR)).filter((f) => /^(jobs|internships)-detail-\d+\.json$/.test(f));
let detailEntries = 0;
for (const f of detailFiles) {
  const d = await readJSON(path.join(DATA_DIR, f));
  for (const [id, v] of Object.entries(d)) {
    detailEntries++;
    const row = rowById.get(id) || null;
    const company = row?.company || v.source || '';
    for (const u of [v.apply?.url, v.announce?.url]) if (u) seeUrl(u, company, row);
  }
}

// 社区汇总仓库（season-history.json）里的投递链接也当种子，只有企业名、没有元数据
const season = await readJSON(path.join(DATA_DIR, 'season-history.json'), null);
let seasonRefs = 0;
for (const [company, list] of Object.entries(season?.companies || {})) {
  for (const it of list || []) {
    if (!it.url) continue;
    seasonRefs++;
    seeUrl(it.url, company, null);
  }
}

// 与在册表去重
for (const h of exZhiyeHosts) zhiyeCands.delete(h);
for (const [k, c] of mokaCands) {
  if (exMokaPortals.has(k) || exMokaOrgs.has(c.org.toLowerCase())) mokaCands.delete(k);
}

const zhiyeList = [...zhiyeCands.values()].map(finalizeCandidate).sort((a, b) => b.refs - a.refs || a.host.localeCompare(b.host));
const mokaList = [...mokaCands.values()].map(finalizeCandidate).sort((a, b) => b.refs - a.refs || a.url.localeCompare(b.url));

console.log(`已扫描详情分片 ${detailFiles.length} 个（${detailEntries} 条详情）、season-history ${seasonRefs} 条链接`);
console.log(`在册表 ${existing.length} 家（北森 ${exZhiyeHosts.size} / Moka portal ${exMokaPortals.size} + org ${exMokaOrgs.size}）`);
console.log(`新候选：北森 ${zhiyeList.length} 个 host，Moka ${mokaList.length} 个门户（飞书招聘链接 ${feishuRefs} 条，暂无适配器不纳入）`);
console.log(`北森候选：单企业 ${zhiyeList.filter((c) => c.companyVariants <= 1).length}，集团门户 ${zhiyeList.filter((c) => c.companyVariants > 1).length}`);
console.log(`Moka 候选：单企业 ${mokaList.filter((c) => c.companyVariants <= 1).length}，多品牌门户 ${mokaList.filter((c) => c.companyVariants > 1).length}`);
console.log('北森样本：', zhiyeList.slice(0, 6).map((c) => `${c.host}=${c.company}`).join(' | '));
console.log('Moka 样本：', mokaList.slice(0, 6).map((c) => `${c.org}/${c.id}=${c.company}`).join(' | '));

if (WRITE && !PROBE) {
  console.error('✗ --write 必须与 --probe 同用，避免把未探活的失效源写进在册表');
  process.exit(1);
}
if (!PROBE) {
  console.log('\n离线盘点完成；加 --probe 联网探活，加 --probe --write 写入在册表');
  process.exit(0);
}

/* ---------- 探活 ---------- */

const zhiyeHeaders = (host) => ({
  'Content-Type': 'application/json',
  Accept: 'application/json, text/plain, */*',
  Origin: `https://${host}`,
  Referer: `https://${host}/campus/jobs`,
  'User-Agent': UA,
});

async function probeZhiye(host) {
  const started = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`https://${host}/api/Jobad/GetJobAdPageList`, {
        method: 'POST',
        headers: zhiyeHeaders(host),
        body: JSON.stringify({
          PageIndex: 0, PageSize: 50, Category: ['2'], KeyWords: '', SpecialType: 0,
          PortalId: '', DisplayFields: ['Category', 'Kind', 'PostDate'],
        }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* 非 JSON：多半是 404 HTML */ }
      const jobs = j && Number.isFinite(Number(j.Count)) ? Number(j.Count) : (Array.isArray(j?.Data) ? j.Data.length : 0);
      const ok = res.ok && !!j && (jobs > 0 || (Array.isArray(j.Data) && j.Data.length > 0));
      return { ok, jobs, status: res.status, ms: Date.now() - started, ...(ok ? {} : { error: j ? '0 个在招岗位' : '非接口响应' }) };
    } catch (e) {
      if (attempt === 2) return { ok: false, jobs: 0, ms: Date.now() - started, error: e.message };
      await sleep(800);
    }
  }
}

async function probeMoka(url) {
  const started = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA },
        redirect: 'manual', // 有效门户会 302 跳转；跟随后会被反爬拦成 fetch failed
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        return { ok: true, status: res.status, ms: Date.now() - started };
      }
      const body = await res.text();
      const gone = /页面不存在|not\s*found/i.test(body);
      const ok = res.status === 200 && !gone;
      return { ok, status: res.status, ms: Date.now() - started, ...(ok ? {} : { error: gone ? '门户不存在' : `HTTP ${res.status}` }) };
    } catch (e) {
      if (attempt === 2) return { ok: false, ms: Date.now() - started, error: e.message };
      await sleep(800);
    }
  }
}

let done = 0;
const totalProbe = zhiyeList.length + mokaList.length;
const tick = (label) => {
  done++;
  if (done % 100 === 0 || done === totalProbe) console.log(`  探活进度 ${done}/${totalProbe}（${label}）`);
};

await mapLimit(zhiyeList, PROBE_CONCURRENCY, async (c) => {
  c.probe = await probeZhiye(c.host);
  tick('北森');
});
await mapLimit(mokaList, PROBE_CONCURRENCY, async (c) => {
  c.probe = await probeMoka(c.url);
  tick('Moka');
});

const zhLive = zhiyeList.filter((c) => c.probe.ok);
const mokaLive = mokaList.filter((c) => c.probe.ok);
console.log(`\n探活结果：北森 ${zhLive.length}/${zhiyeList.length} 有在招岗位，Moka ${mokaLive.length}/${mokaList.length} 门户有效`);
const printTop = (label, list) => {
  const top = [...list].sort((a, b) => (b.probe.jobs || 0) - (a.probe.jobs || 0) || b.refs - a.refs).slice(0, 10);
  console.log(`  ${label} Top10：` + top.map((c) => `${c.company}(${c.probe.jobs ?? 'ok'}岗)`).join('、'));
};
printTop('北森', zhLive);
printTop('Moka', mokaLive);

/* ---------- 合并写入 ---------- */

const usedKeys = new Set(existing.map((c) => c.key));
const usedCompanies = new Set(exCompanies);
const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function makeKey(ats, slug) {
  const base = `${ats}-${slug || 'portal'}`;
  let key = base;
  for (let n = 2; usedKeys.has(key); n++) key = `${base}-${n}`;
  usedKeys.add(key);
  return key;
}

function toEntry(c) {
  if (c.ats === 'beisen') {
    const slug = slugify(c.host.replace(/\.zhiye\.com$/, ''));
    return {
      company: c.company, key: makeKey('beisen', slug), ats: 'beisen', url: c.url, host: c.host,
      ownership: c.ownership, industries: c.industries,
    };
  }
  return {
    company: c.company, key: makeKey('moka', slugify(c.org)), ats: 'moka', url: c.url,
    ownership: c.ownership, industries: c.industries,
  };
}

// 入选规则：探活通过；单企业候选若企业名已在册则跳过（避免同企业重复抓）；集团门户不受此限
const added = [];
let skippedCovered = 0;
for (const c of [...zhLive, ...mokaLive]) {
  const single = c.companyVariants <= 1;
  if (single && usedCompanies.has(companyKey(c.company))) { skippedCovered++; c.action = 'skip-covered'; continue; }
  const entry = toEntry(c);
  added.push(entry);
  c.action = 'added';
  if (single) usedCompanies.add(companyKey(c.company));
}
for (const list of [zhiyeList, mokaList]) {
  for (const c of list) if (!c.probe.ok) c.action = 'dead';
}

const report = {
  generatedAt: new Date().toISOString(),
  stats: {
    existing: existing.length,
    detailEntries,
    zhiye: { candidates: zhiyeList.length, live: zhLive.length },
    moka: { candidates: mokaList.length, live: mokaLive.length },
    feishuRefs,
    skippedCovered,
    added: added.length,
  },
  candidates: [...zhiyeList, ...mokaList].map((c) => ({
    ats: c.ats,
    url: c.url,
    ...(c.host && c.ats === 'beisen' ? { host: c.host } : {}),
    company: c.company,
    companyVariants: c.companyVariants,
    refs: c.refs,
    ownership: c.ownership,
    industries: c.industries,
    probe: c.probe,
    action: c.action,
  })),
};

if (WRITE) {
  const next = [...existing, ...added];
  await writeFile(ATS_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`\n已并入 ${added.length} 家（跳过已在册同企业 ${skippedCovered} 个），在册表 ${existing.length} → ${next.length}`);
  const byZh = added.filter((c) => c.ats === 'beisen').length;
  console.log(`  其中北森 +${byZh}，Moka +${added.length - byZh}`);
  console.log('  末尾新增：' + added.slice(0, 12).map((c) => c.company).join('、') + ' 等');
} else {
  console.log(`\n（未加 --write，未修改在册表）预计可并入 ${added.length} 家，跳过已在册同企业 ${skippedCovered} 个`);
}

await writeFile(REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(`发现报告：${REPORT_FILE}`);
