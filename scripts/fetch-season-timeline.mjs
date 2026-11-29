// 抓取牛客「校招日程」，生成 data/season-timeline.json —— 每家企业历年各批次的网申起止日期。
//
// 数据来源：https://www.nowcoder.com/jobs/school/schedule（服务端渲染，无需登录）
// 站点自身限制：单次请求只渲染 20 条，翻页参数无效、全量列表需登录。
// 所以这里用「批次 × 行业」二维筛选来切片：每个组合各返回 20 条，且彼此基本不重复，
// 组合起来能覆盖到几百上千家企业，而不是只有首屏那 20 家。
//
// 用途：抽屉里的「春秋招时间规律」原来只能按本站已收录公告的月份推算，
// 这里补上真实的「某企业 27 届秋招 8/12 开始网申、12/31 截止」这种一手日期。
//
// 用法：node scripts/fetch-season-timeline.mjs [--dry]
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'data', 'season-timeline.json');
const BASE = 'https://www.nowcoder.com/jobs/school/schedule';
const ANCHOR = 'window.__INITIAL_STATE__=';
const DRY = process.argv.includes('--dry');

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml',
  'accept-language': 'zh-CN,zh;q=0.9',
  referer: 'https://www.nowcoder.com/',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从 SSR 里按括号配对切出 __INITIAL_STATE__ 的 JSON（跳过字符串内的括号） */
function sliceJson(src, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

/** 取一页 scheduleData。页面偶发返回不带 SSR 数据的外壳，所以带重试。 */
async function fetchSchedule(query = '', tries = 4) {
  for (let t = 0; t < tries; t++) {
    try {
      const res = await fetch(BASE + query, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      const html = await res.text();
      const anchor = html.indexOf(ANCHOR);
      if (anchor >= 0) {
        const json = sliceJson(html, html.indexOf('{', anchor));
        if (json) {
          const app = JSON.parse(json)?.app?.['120'];
          if (app?.scheduleData) return app;
        }
      }
    } catch {
      /* 网络抖动，退避后重试 */
    }
    await sleep(900 * (t + 1));
  }
  return null;
}

/** 毫秒时间戳 → YYYY-MM-DD（按北京时间，避免跨零点偏一天） */
function toDate(ms) {
  if (!ms) return null;
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return null;
  const cn = new Date(d.getTime() + 8 * 3600 * 1000);
  return cn.toISOString().slice(0, 10);
}

const records = [];
const seen = new Set();
let combos = 0;
let failed = 0;

function collect(app, label) {
  const rows = app?.scheduleData?.datas ?? [];
  let added = 0;
  for (const r of rows) {
    const name = String(r.name ?? '').trim();
    if (!name) continue;
    const key = `${r.companyId}:${r.batch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const start = toDate(r.wangshenBeginDate);
    const end = toDate(r.wangshenEndDate);
    // 没有网申起止的记录没有价值，跳过（部分卡片只挂「正在收集中」）
    if (!start && !end) continue;
    records.push({
      companyName: name,
      companyId: r.companyId,
      batch: r.batch,
      batchName: String(r.batchName ?? '').trim(),
      start,
      end,
      supplementStart: toDate(r.supplementBeginDate),
      supplementEnd: toDate(r.supplementEndDate),
      cities: Array.isArray(r.cityList) ? r.cityList.slice(0, 12) : [],
      industries: Array.isArray(r.industryList) ? r.industryList.slice(0, 6) : [],
      updateTime: toDate(r.wangshenUpdateTime),
      sourceUrl: `${BASE}?batch=${r.batch}`,
    });
    added++;
  }
  combos++;
  console.log(`  [${String(combos).padStart(3)}] ${label.padEnd(28)} 返回 ${String(rows.length).padStart(2)} 条，新增 ${added}，累计 ${records.length}`);
  return added;
}

console.log('读取筛选维度 ...');
const first = await fetchSchedule('');
if (!first) {
  console.error('首页取不到数据，终止（站点结构可能变了）');
  process.exitCode = 1;
} else {
  collect(first, '基准（无筛选）');

  // 批次：只有这里出现的批次数才存在（id 空间已在 1150 以下验证为空）
  const batches = (first.batchTags ?? []).filter((t) => t?.id);
  // 行业/性质筛选：propertyTags 里 id>0 的才是有效项
  const types = (first.propertyTags ?? []).filter((t) => t?.id > 0);

  console.log(`\n批次 ${batches.length} 个 / 筛选维度 ${types.length} 个`);
  console.log(`组合数约 ${batches.length} × ${types.length + 1} = ${batches.length * (types.length + 1)}\n`);

  for (const b of batches) {
    // 该批次不筛行业
    const appBase = await fetchSchedule(`?batch=${b.id}`);
    if (appBase) collect(appBase, `batch=${b.id} ${b.name}`);
    else failed++;
    await sleep(600);

    for (const t of types) {
      const app = await fetchSchedule(`?batch=${b.id}&type=${t.id}`);
      if (app) collect(app, `${b.name} × ${t.name}`);
      else failed++;
      await sleep(450);
    }
  }

  // 按公司聚合
  const companies = {};
  for (const r of records) {
    (companies[r.companyName] ??= []).push({
      batchName: r.batchName,
      batch: r.batch,
      start: r.start,
      end: r.end,
      supplementStart: r.supplementStart,
      supplementEnd: r.supplementEnd,
    });
  }
  // 每家内按批次 id 从新到旧
  for (const list of Object.values(companies)) list.sort((a, b) => b.batch - a.batch);

  const payload = {
    generatedAt: new Date().toISOString(),
    source: BASE,
    note: '数据抓取自牛客校招日程（服务端渲染页）。单次仅渲染 20 条，已通过「批次 × 行业」筛选切片扩充；站点全量需登录。',
    stats: { records: records.length, companies: Object.keys(companies).length, combos, failed },
    companies,
    records,
  };

  const names = Object.keys(companies);
  console.log(`\n=== 汇总 ===`);
  console.log(`  记录 ${records.length} 条 / 企业 ${names.length} 家 / 请求 ${combos} 次（失败 ${failed}）`);
  const multi = names.filter((n) => companies[n].length > 1);
  console.log(`  有多个批次记录的企业: ${multi.length} 家`);
  for (const n of multi.slice(0, 8)) {
    console.log(`    ${n}: ${companies[n].map((x) => `${x.batchName}(${x.start}~${x.end})`).join('  ')}`);
  }

  if (DRY) {
    console.log('\n--dry 模式，不写文件');
  } else {
    await writeFile(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`\n已写入 ${OUT}（${(JSON.stringify(payload).length / 1024).toFixed(0)} KB）`);
  }
}