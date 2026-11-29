// 抓取「历年校招时间线」——同一家企业不同届次的秋招 / 春招 / 提前批 / 实习启动日期。
//
// 为什么不用牛客：牛客「校招日程」的列表语义是「一家企业只挂一条当前日程」，
// 实测 25春招 与 26春招 的企业池交集为 0，天然给不了跨年对比。
//
// 这里改用按届维护的社区汇总仓库（markdown 表格，静态可抓、无需登录）：
//   表格结构统一为 | 公司 | [招聘类型](投递链接) | 日期 | 地点 | 备注 |
//   章节标题（## 春招篇 / ### 校招提前批 / ### 校招正式批 / ## 实习篇）给出批次语义。
// 组合「章节 + 类型文字 + 届次」就得到「某企业 2025届秋招提前批 于 2024-05-17 启动」这类一手日期。
//
// 用法：node scripts/fetch-season-history.mjs [--dry]
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'data', 'season-history.json');
const DRY = process.argv.includes('--dry');

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
};

// 源清单：届次 → 仓库文件。raw.githubusercontent 与 jsdelivr 双通道，谁通用谁。
const SOURCES = [
  { gradYear: 2024, repo: 'NAOSI-DLUT/Campus2024', branch: 'master', file: 'README.md', note: '2024届（2023年秋招）' },
  { gradYear: 2024, repo: 'NAOSI-DLUT/Campus2024', branch: 'master', file: 'intern.md', note: '2024届实习' },
  { gradYear: 2025, repo: 'NAOSI-DLUT/Campus2025', branch: 'master', file: 'README.md', note: '2025届（2024年秋招）' },
  { gradYear: 2026, repo: 'namewyf/Campus2026', branch: 'main', file: 'README.md', note: '2026届（2025年秋招）' },
  { gradYear: 2026, repo: 'XiaomingX/Campus2026', branch: 'main', file: 'README.md', note: '2026届（补充）' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 双通道取文本：raw 直连失败就换 jsdelivr */
async function fetchText(src) {
  const urls = [
    `https://raw.githubusercontent.com/${src.repo}/${src.branch}/${src.file}`,
    `https://cdn.jsdelivr.net/gh/${src.repo}@${src.branch}/${src.file}`,
  ];
  for (const url of urls) {
    for (let t = 0; t < 3; t++) {
      try {
        const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
        if (res.ok) return { text: await res.text(), url: urls[0] };
      } catch { /* 换通道 / 退避重试 */ }
      await sleep(1200 * (t + 1));
    }
  }
  return null;
}

/** `| 腾讯 | [秋招](url) | 2024/7/9 | … |` → { name, typeText, link, date } */
function parseRow(line) {
  const cells = line.split('|').slice(1, -1).map((c) => c.trim());
  if (cells.length < 3) return null;
  const name = cleanCompany(cells[0]);
  if (!name || /^公司$|^企业$|^-+$/.test(name)) return null;
  const typeCell = cells[1];
  const links = [...typeCell.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)];
  const typeText = links.length ? links.map((m) => m[1]).join(' ') : stripMd(typeCell);
  const link = links[0]?.[2] || '';
  // 日期通常在第 3 列；个别表把备注放在第 3 列，所以扫前 4 列里第一个像日期的
  let date = null;
  for (let i = 2; i < Math.min(cells.length, 5) && !date; i++) date = parseDate(cells[i]);
  if (!date) return null;
  return { name, typeText, link, date };
}

const stripMd = (s) => String(s || '').replace(/\*\*/g, '').replace(/<[^>]+>/g, '').trim();

function cleanCompany(s) {
  return stripMd(String(s || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'))
    .replace(/\s+/g, '')
    .replace(/^[*·•\-\s]+/, '')
    .replace(/[*·•\-\s]+$/, '');
}

/** 2024/7/9、2024-07-09、2024.7.9、2024年7月9日 → 2024-07-09 */
function parseDate(cell) {
  const m = /(20\d{2})\s*[/\-.年]\s*(\d{1,2})\s*[/\-.月]\s*(\d{1,2})/.exec(stripMd(cell));
  if (!m) return null;
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return `${m[1]}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

/** 把「章节路径 + 类型文字」归到统一批次名。顺序不能调：先判实习与提前批。 */
function categorize(text) {
  if (/寒假/.test(text)) return '寒假实习';
  if (/暑期/.test(text)) return '暑期实习';
  if (/日常实习/.test(text)) return '日常实习';
  if (/实习/.test(text)) return '实习';
  if (/提前批/.test(text)) return '提前批';
  if (/春招/.test(text)) return '春招';
  if (/秋招|正式批/.test(text)) return '秋招';
  if (/校招|校园招聘/.test(text)) return '秋招';
  return '';
}

/** 解析一份 markdown：维护章节栈，逐行取表格数据 */
function parseDoc(text, src) {
  const headings = [];   // [{level, text}]
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      const level = h[1].length;
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ level, text: stripMd(h[2]) });
      continue;
    }
    if (!line.startsWith('|') || /^\|[\s:|-]+\|?$/.test(line)) continue;
    const row = parseRow(line);
    if (!row) continue;
    const path = headings.map((x) => x.text).join(' › ');
    const sectionPath = headings.map((x) => x.text).filter((t) => /春招|秋招|实习|校招|提前批|正式批/.test(t)).join(' ');
    const batch = categorize(`${sectionPath} ${row.typeText}`);
    if (!batch) continue;
    out.push({
      company: row.name,
      gradYear: src.gradYear,
      batch,
      date: row.date,
      url: row.link,
      typeText: row.typeText,
      section: path,
      source: `${src.repo}/${src.file}`,
    });
  }
  return out;
}

const records = [];
const seen = new Set();
const usedSources = [];

for (const src of SOURCES) {
  const got = await fetchText(src);
  if (!got) {
    console.log(`✗ ${src.repo}/${src.file} 取不到（网络或仓库变动）`);
    continue;
  }
  const rows = parseDoc(got.text, src);
  let added = 0;
  for (const r of rows) {
    const key = `${r.company}:${r.gradYear}:${r.batch}`;
    if (seen.has(key)) continue;   // 同公司同届同批次只留第一条
    seen.add(key);
    records.push(r);
    added++;
  }
  usedSources.push({ gradYear: src.gradYear, repo: src.repo, file: src.file, url: got.url, note: src.note, parsed: rows.length, added });
  console.log(`✓ ${String(src.gradYear)}届 ${src.repo}/${src.file}  解析 ${String(rows.length).padStart(3)} 行，新增 ${String(added).padStart(3)}，累计 ${records.length}`);
}

// 统计「同届次 + 同批次 + 同日期」被多少家企业共用。
// 数量特别大的（如 2024-03-14 被 40 家共用）是维护者批量补录日，
// 不是各企业真实的网申启动日，前端需要据此降级展示，避免误导。
const dateBucket = {};
for (const r of records) {
  const k = `${r.gradYear}:${r.batch}:${r.date}`;
  (dateBucket[k] ??= []).push(r.company);
}
const sharedOf = (r) => (dateBucket[`${r.gradYear}:${r.batch}:${r.date}`] || []).length;
const BULK_THRESHOLD = 8;

// 按公司聚合，同公司内届次从新到旧、同届内日期从早到晚
const companies = {};
for (const r of records) {
  const shared = sharedOf(r);
  (companies[r.company] ??= []).push({
    gradYear: r.gradYear,
    batch: r.batch,
    date: r.date,
    url: r.url || '',
    source: r.source,
    // shared ≥ 阈值说明该日期是批量登记日，只可信到「月份」
    shared: shared > 1 ? shared : 1,
    bulk: shared >= BULK_THRESHOLD,
  });
}
for (const list of Object.values(companies)) {
  list.sort((a, b) => b.gradYear - a.gradYear || a.date.localeCompare(b.date) || a.batch.localeCompare(b.batch));
}

const gradYearCount = {};
for (const r of records) gradYearCount[r.gradYear] = (gradYearCount[r.gradYear] || 0) + 1;
const batchCount = {};
for (const r of records) batchCount[r.batch] = (batchCount[r.batch] || 0) + 1;
const bulkDates = Object.entries(dateBucket)
  .filter(([, names]) => names.length >= BULK_THRESHOLD)
  .map(([k, names]) => ({ key: k, count: names.length }))
  .sort((a, b) => b.count - a.count);

const payload = {
  generatedAt: new Date().toISOString(),
  note: '抓取自按届维护的社区校招汇总仓库（markdown 表格）。日期为公告里写的投递/更新日期，可视为该批次网申开启时间；个别仓库标注为「预计启动时间」。bulk=true 表示该日期被大量企业共用，属维护者批量登记日，只可信到月份。以企业官方公告为准。',
  stats: {
    records: records.length,
    companies: Object.keys(companies).length,
    gradYears: gradYearCount,
    batches: batchCount,
    sources: usedSources.length,
    bulkDates: bulkDates.slice(0, 20),
    bulkThreshold: BULK_THRESHOLD,
  },
  sources: usedSources,
  companies,
  records,
};

console.log('\n=== 汇总 ===');
console.log(`  记录 ${records.length} 条 / 企业 ${Object.keys(companies).length} 家`);
console.log(`  届次分布: ${JSON.stringify(gradYearCount)}`);
console.log(`  批次分布: ${JSON.stringify(batchCount)}`);
const multi = Object.entries(companies).filter(([, v]) => new Set(v.map((x) => x.gradYear)).size > 1);
console.log(`  跨 ≥2 届的企业: ${multi.length} 家`);
console.log(`  批量登记日（≥${BULK_THRESHOLD} 家共用）: ${bulkDates.length} 个，最多 ${bulkDates[0]?.key} 共 ${bulkDates[0]?.count} 家`);
for (const [n, v] of multi.slice(0, 8)) {
  console.log(`    ${n}: ${v.map((x) => `${x.gradYear}届${x.batch}@${x.date}`).join('  ')}`);
}

if (DRY) console.log('\n--dry 模式，不写文件');
else {
  await writeFile(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`\n已写入 ${OUT}（${(JSON.stringify(payload).length / 1024).toFixed(0)} KB）`);
}