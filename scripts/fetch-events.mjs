/* 抓取高校就业网公开的宣讲会/招聘会日历，输出 data/events.json
 *
 * 7 所高校使用同一套就业系统，公开接口为：
 *   POST {base}/f/recruitmentFair/ajax_frontRecruitfair
 *   fairType=1 校内招聘会 / 3 空中宣讲会
 * 只保留未结束、且开始时间在未来 90 天内的场次。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const SCHOOLS = [
  { key: 'bit', name: '北京理工大学', city: '北京', base: 'https://career.bit.edu.cn' },
  { key: 'buaa', name: '北京航空航天大学', city: '北京', base: 'https://career.buaa.edu.cn' },
  { key: 'pku', name: '北京大学', city: '北京', base: 'https://scc.pku.edu.cn' },
  { key: 'bnu', name: '北京师范大学', city: '北京', base: 'https://career.bnu.edu.cn' },
  { key: 'ustb', name: '北京科技大学', city: '北京', base: 'https://job.ustb.edu.cn' },
  { key: 'bjtu', name: '北京交通大学', city: '北京', base: 'https://job.bjtu.edu.cn' },
  { key: 'dlut', name: '大连理工大学', city: '大连', base: 'https://job.dlut.edu.cn' },
];

const PAGE_SIZE = 100;
const MAX_PAGES = 8;
const HORIZON_DAYS = 90;

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function parseTime(s) {
  const m = String(s || '').match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : '';
}

async function fetchFairPage(base, fairType, pageNo) {
  const body = new URLSearchParams({ fairType, pageNo: String(pageNo), pageSize: String(PAGE_SIZE), title: '' });
  const res = await fetch(`${base}/f/recruitmentFair/ajax_frontRecruitfair`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: `${base}/frontpage/x/html/recruitmentFairList.html?type=${fairType}`,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.state !== 1 || !json.object) throw new Error(json.msg || '接口返回异常');
  return json.object;
}

// 单次 fetch 受网络波动影响大（2026-12-29 实测一次跑完 6/7 所学校整校 fetch failed，
// 紧接着单测各校又全通），每页失败时重试 2 次再放弃，避免一次抖动就漏掉整所学校。
async function fetchFairPageRetry(base, fairType, pageNo, tries = 3) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fetchFairPage(base, fairType, pageNo);
    } catch (e) {
      lastErr = e;
      if (i < tries) await new Promise((r) => setTimeout(r, 800 * 2 ** (i - 1) + Math.floor(Math.random() * 300)));
    }
  }
  throw lastErr;
}

async function collectSchool(school) {
  const now = Date.now();
  const horizon = now + HORIZON_DAYS * 86400000;
  const out = [];
  const seen = new Set();
  let okPages = 0;

  for (const fairType of ['1', '3']) {
    for (let p = 1; p <= MAX_PAGES; p++) {
      let obj;
      try {
        obj = await fetchFairPageRetry(school.base, fairType, p);
      } catch (e) {
        console.warn(`  ${school.name} 第 ${p} 页失败：${e.message}`);
        break;
      }
      okPages += 1;
      const list = obj.list || [];
      if (!list.length) break;
      for (const it of list) {
        const start = parseTime(it.startTime);
        const end = parseTime(it.endTime) || start;
        if (!start || seen.has(it.id)) continue;
        const startMs = new Date(start).getTime();
        const endMs = new Date(end).getTime();
        if (it.isExpired === '1' || !(endMs >= now)) continue;
        if (startMs > horizon) continue;
        seen.add(it.id);
        out.push({
          id: `evt_${school.key}_${it.id}`,
          school: school.name,
          schoolKey: school.key,
          schoolCity: school.city,
          title: String(it.title || '').trim(),
          company: String(it.corporationinfo?.name || '').trim(),
          start,
          end,
          date: start.slice(0, 10),
          place: String(it.place || it.fieldExport || '').trim(),
          online: fairType === '3',
          url: it.url ? new URL(it.url, school.base).href : school.base,
        });
      }
      if (p >= (obj.totalPage || 1)) break;
      // 列表按时间倒序时，出现已过期页即可提前停止
      if (list.every((x) => x.isExpired === '1')) break;
    }
  }
  return { rows: out, failed: okPages === 0 };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }));
  return out;
}

const results = await mapLimit(SCHOOLS, 3, async (s) => {
  const res = await collectSchool(s);
  console.log(`${s.name}：${res.rows.length} 场未结束宣讲会${res.failed ? '（整校抓取失败，尝试沿用旧数据）' : ''}`);
  return { school: s, ...res };
});

// 整校抓取失败（网络抖动/站点临时不可用）时，沿用上次 events.json 里该校尚未结束的场次，
// 避免一次失败就把这所学校的宣讲会全部抹掉
let prevEvents = [];
try {
  const old = JSON.parse(await readFile(path.join(DATA_DIR, 'events.json'), 'utf8'));
  if (Array.isArray(old.events)) prevEvents = old.events;
} catch { /* 首次运行无旧文件 */ }
const failedKeys = new Set(results.filter((r) => r.failed).map((r) => r.school.key));
const nowMs = Date.now();
const kept = prevEvents.filter((e) => failedKeys.has(e.schoolKey) && new Date(e.end || e.start).getTime() >= nowMs);
if (kept.length) console.log(`抓取失败的学校沿用未过期旧场次 ${kept.length} 场`);

const byId = new Map();
for (const e of [...results.flatMap((r) => r.rows), ...kept]) {
  if (e && e.title && !byId.has(e.id)) byId.set(e.id, e);
}
const events = [...byId.values()].sort((a, b) => a.start.localeCompare(b.start));

const payload = {
  v: 1,
  generatedAt: new Date().toISOString(),
  today: ymd(new Date()),
  horizonDays: HORIZON_DAYS,
  schools: SCHOOLS.map(({ key, name, city, base }) => ({ key, name, city, url: `${base}/frontpage/${key}/html/recruitmentFairList.html?type=1` })),
  count: events.length,
  events,
};

await writeFile(path.join(DATA_DIR, 'events.json'), JSON.stringify(payload), 'utf8');
console.log(`完成：${events.length} 场宣讲会，覆盖 ${SCHOOLS.length} 所高校 → data/events.json`);
