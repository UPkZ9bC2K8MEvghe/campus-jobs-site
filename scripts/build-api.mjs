/**
 * 公开只读数据接口的「产品化」生成器。
 *
 * 站点本来就已经把 data/*.json 挂在 CDN 上，本质是一个未文档化的只读 API。
 * 本脚本做三件事，让外部调用方（脚本、第三方站、AI Agent）能稳定接入：
 *   1. 生成 data/index.json —— 接口清单：端点、体积、行数、数据截至时间；
 *   2. 生成 dist/api.html —— 人类与爬虫可读的接口文档页；
 *   3. 把同一份 index.json 也写进 dist，保证线上与仓库镜像一致。
 *
 * 幂等的关键：index.json 里只放「来自数据内容」的时间戳（changelog.generatedAt），
 * 不放文件 mtime。否则每日 sync 都会刷新 mtime，导致 index.json 天天变，
 * 镜像仓库的「数据无变化」判断失效，白提交一次 commit。
 *
 * 另外 index.json 必须排除在 build-config.mjs 的数据版本哈希之外（已在那边过滤），
 * 否则它一旦变化就会让前端所有数据请求的 ?v= 失效，等于每次构建都强制用户重下全量数据。
 *
 * 用法：node scripts/build-api.mjs（在 build-static.mjs 之后执行）
 */
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { countOpenCompanies } from './lib/company-filter.mjs';
import { decodeRows } from './lib/rows-codec.mjs';
import { siteUrl } from './lib/site-config.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIST = path.join(ROOT, 'dist');
// site.config.json 只存在于本地仓库，Cloudflare Pages 构建环境里没有这个文件，
// siteUrl() 会安静地返回空串，canonical / og:url / 示例代码里的地址就全部退化成相对路径。
// CF Pages 自带的 CF_PAGES_URL（形如 https://xxx.pages.dev）可以兜底；
// 绑定自定义域名后在环境变量里设 SITE_URL 即可覆盖。
const SITE = siteUrl() || String(process.env.CF_PAGES_URL || '').replace(/\/+$/, '');

/**
 * 把 UTC 时间戳换算成北京时间的 YYYY-MM-DD，与 export-data / archive-daily / build-batch-history
 * 里的 beijingDate 保持同一口径。CI runner 时区是 UTC，直接截取 ISO 前 10 位会按 UTC 记日，
 * 于是北京时间早上跑完的批次会被写成前一天。
 */
const beijingDate = (value) => new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const buffers = new Map();
/** 读 data/ 下的文件，缓存原始字节（后面要报体积，避免重复 IO） */
async function raw(name) {
  if (!buffers.has(name)) buffers.set(name, await readFile(path.join(DATA, name)));
  return buffers.get(name);
}
async function json(name) {
  return JSON.parse((await raw(name)).toString('utf8'));
}
async function size(name) {
  try {
    return (await raw(name)).length;
  } catch {
    return 0;
  }
}

// ---------- 采集 ----------

// 保留原始 payload：index.json 里的 format 字段要如实标注数据文件自报的编码版本。
// 线上已切到 v3、本地仍是 v2，写死成 rows-v2 会让外部客户端按错版本理解数据。
const jobsPayload = await json('jobs.json');
const internshipsPayload = await json('internships.json');
const jobs = decodeRows(jobsPayload);
const internships = decodeRows(internshipsPayload);
const rowsFormat = (payload) => `rows-v${payload?.v ?? 2}`;
const dashboard = await json('dashboard.json');
const changelog = await json('changelog.json');
const questions = await json('questions.json');
const reviews = await json('reviews.json');

/** 详情分片是「岗位 id → 详情」的 map，按 id 直取，无需解码 */
async function shards(prefix) {
  const names = (await readdir(DATA))
    .filter((n) => n.startsWith(`${prefix}-detail-`) && n.endsWith('.json'))
    .sort((a, b) => Number(a.match(/-(\d+)\.json$/)[1]) - Number(b.match(/-(\d+)\.json$/)[1]));
  let bytes = 0;
  let rows = 0;
  for (const name of names) {
    bytes += await size(name);
    rows += Object.keys(await json(name)).length;
  }
  return { count: names.length, bytes, rows, last: names.length ? names.length - 1 : 0 };
}

const jobShards = await shards('jobs');
const internShards = await shards('internships');

// 企业数用与站内企业页完全相同的口径（在招 + 剔脏名），否则文档上的企业数会比
// “站内企业页”多出一截，看起来像是数据不一致。另有 companyNames 记录历史全部名称数。
const todayStr = (() => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
})();
const allRows = [...jobs, ...internships];
const companies = countOpenCompanies(allRows, todayStr);
const companyNames = new Set(allRows.map((r) => String(r.company || '').trim()).filter(Boolean)).size;

const asOf = changelog.generatedAt || dashboard.generatedAt || null;

// ---------- 端点清单 ----------

// format: rows-vN 表示列式紧凑编码（N 为数据文件自报的版本，目前是 v2 或 v3），
//         必须用 /scripts/lib/rows-codec.mjs 解码；json 表示可直接消费的普通 JSON。
const endpoints = [
  {
    path: '/data/jobs.json', format: rowsFormat(jobsPayload), rows: jobs.length, bytes: await size('jobs.json'),
    title: '校招岗位列表', desc: '全部校招岗位，含公司、届次、批次、城市、学历、截止时间、投递地址。数据量大，建议配合详情分片使用。',
  },
  {
    path: '/data/internships.json', format: rowsFormat(internshipsPayload), rows: internships.length, bytes: await size('internships.json'),
    title: '实习岗位列表', desc: '全部实习岗位，字段与校招列表一致。',
  },
  {
    path: `/data/jobs-detail-{0..${jobShards.last}}.json`, format: 'json', rows: jobShards.rows, bytes: jobShards.bytes,
    title: '校招岗位详情分片', desc: `按岗位 id 直接取值的 map，共 ${jobShards.count} 个分片。含公告链接、投递入口、专业要求与公告正文摘要。`,
  },
  {
    path: `/data/internships-detail-{0..${internShards.last}}.json`, format: 'json', rows: internShards.rows, bytes: internShards.bytes,
    title: '实习岗位详情分片', desc: `结构同上，共 ${internShards.count} 个分片。`,
  },
  {
    path: '/data/facets.json', format: 'json', rows: null, bytes: await size('facets.json'),
    title: '筛选维度聚合', desc: '行业、城市、企业性质、学历、批次等维度的取值与计数，可用于自建筛选器或做分布分析。',
  },
  {
    path: '/data/dashboard.json', format: 'json', rows: null, bytes: await size('dashboard.json'),
    title: '站点统计快照', desc: '总量卡片、热门岗位关键词、城市分布、近期截止岗位。适合做概览类展示。',
  },
  {
    path: '/data/questions.json', format: 'json', rows: questions.total ?? null, bytes: await size('questions.json'),
    title: '面试题库', desc: '整理后的校招面试常见问题与参考答案。',
  },
  {
    path: '/data/reviews.json', format: 'json', rows: reviews.companyCount ?? null, bytes: await size('reviews.json'),
    title: '面经分享', desc: '按企业归集的面经内容。',
  },
  {
    path: '/data/soe.json', format: 'json', rows: null, bytes: await size('soe.json'),
    title: '央国企招聘入口', desc: '央国企与事业单位官方招聘平台名录及链接。',
  },
  {
    path: '/data/ats-companies.json', format: 'json', rows: null, bytes: await size('ats-companies.json'),
    title: 'ATS 企业清单', desc: '已知使用第三方招聘系统（ATS）的企业，便于按系统类型做定向抓取。',
  },
  {
    path: '/data/changelog.json', format: 'json', rows: null, bytes: await size('changelog.json'),
    title: '每日变更记录', desc: '相对上一日的岗位新增与移除，可用于增量同步而不是全量拉取。',
  },
  {
    path: '/data/fetch-health.json', format: 'json', rows: null, bytes: await size('fetch-health.json'),
    title: '采集健康度', desc: '各来源最近一次抓取的状态与连续失败次数，便于判断某个来源是否停更。',
  },
];

const index = {
  api: 'v1',
  name: '校招信息查询 · 公开只读数据接口',
  site: SITE,
  asOf,
  counts: {
    jobs: jobs.length,
    internships: internships.length,
    companies,
    companyNames,
    questions: questions.total ?? null,
    reviews: reviews.companyCount ?? null,
  },
  decoder: '/scripts/lib/rows-codec.mjs',
  fields: {
    id: '岗位唯一标识，与详情分片的 key 对应',
    company: '企业名称',
    positions: '岗位名称数组',
    cities: '工作城市数组',
    gradYears: '面向届次（数字年份）',
    gradUnlimited: '是否不限届',
    batches: '招聘批次（秋招 / 春招 / 实习等）',
    degree: '学历要求数组',
    deadline: '投递截止日期 YYYY-MM-DD，null 表示未标注',
    updatedAt: '该条记录在本站的更新时间',
    sourceUrl: '企业官方公告原始链接，用于核对与溯源',
    note: '公告正文摘要，超长内容已截断，完整内容见 sourceUrl',
  },
  endpoints,
  notes: [
    '本站为纯静态只读接口，无需鉴权，不保证 SLA，请自行缓存并做失败重试。',
    '默认只展示未截止岗位；如需全量历史，请结合 deadline 字段自行过滤。',
    '数据整理自企业公开招聘公告，请以企业官网最新公告为准，并保留来源标注。',
  ],
};

// ---------- 写入（幂等） ----------

const indexText = `${JSON.stringify(index, null, 2)}\n`;

async function writeIfChanged(file, content) {
  let prev = null;
  try {
    prev = await readFile(file, 'utf8');
  } catch {
    /* 首次生成 */
  }
  if (prev === content) return false;
  await writeFile(file, content, 'utf8');
  return true;
}

const indexChanged = await writeIfChanged(path.join(DATA, 'index.json'), indexText);

let distExists = true;
try {
  await access(DIST);
} catch {
  distExists = false;
}

// ---------- 文档页 ----------

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

const endpointRows = endpoints
  .map(
    (e) => `      <tr>
        <td><code>${esc(e.path)}</code></td>
        <td>${esc(e.title)}</td>
        <td>${e.format.startsWith('rows-') ? `<span class="tag tag-warn">${e.format}</span>` : '<span class="tag">json</span>'}</td>
        <td class="num">${e.rows ? e.rows.toLocaleString('zh-CN') : '—'}</td>
        <td class="num">${kb(e.bytes)}</td>
        <td>${esc(e.desc)}</td>
      </tr>`,
  )
  .join('\n');

const fieldRows = Object.entries(index.fields)
  .map(([k, v]) => `        <tr><td><code>${esc(k)}</code></td><td>${esc(v)}</td></tr>`)
  .join('\n');

// asOf 是 UTC 的 ISO 时间戳（机器可读，保持原样），展示层换成北京时间的日期：
// 例如 2026-11-30 07:34 CST 生成的数据，asOf 是 2026-11-29T23:34Z，
// 直接截前 10 位会让接口文档页写成「数据截至 2026-11-29」，看起来像停更了一天。
const dateText = asOf ? beijingDate(asOf) : '未知';

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>公开数据接口 · 校招岗位与实习数据 API | 校招信息查询</title>
<meta name="description" content="校招信息查询站点公开的只读数据接口文档：${index.counts.jobs.toLocaleString('zh-CN')} 条校招岗位、${index.counts.internships.toLocaleString('zh-CN')} 条实习岗位、${companies.toLocaleString('zh-CN')} 家企业，免鉴权，可按需缓存与增量同步。">
<meta name="keywords" content="校招数据接口,岗位数据API,实习数据API,校招API,招聘数据,开放数据">
<link rel="canonical" href="${SITE}/api">
<meta name="robots" content="index,follow">
<meta name="theme-color" content="#2b59ff">
<meta property="og:type" content="article">
<meta property="og:site_name" content="校招信息查询">
<meta property="og:title" content="公开数据接口 · 校招岗位与实习数据 API">
<meta property="og:description" content="免鉴权的只读数据接口，含岗位列表、详情分片、面试题库与每日变更记录。">
<meta property="og:url" content="${SITE}/api">
<meta property="og:locale" content="zh_CN">
<link rel="stylesheet" href="/assets/styles.css">
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "WebPage",
  "name": "公开数据接口 · 校招岗位与实习数据 API",
  "url": "${SITE}/api",
  "inLanguage": "zh-CN",
  "isPartOf": { "@type": "WebSite", "name": "校招信息查询", "url": "${SITE}/" },
  "about": {
    "@type": "Dataset",
    "name": "校招与实习岗位数据集",
    "description": "整理自企业官方招聘公告的校招与实习岗位数据。",
    "isAccessibleForFree": true,
    "inLanguage": "zh-CN",
    "dateModified": "${asOf || ''}",
    "creator": { "@type": "Organization", "name": "校招信息查询", "url": "${SITE}/" }
  }
}
</script>
<style>
  body { --wrap: 1000px; }
  .doc-wrap { max-width: var(--wrap); margin: 0 auto; padding: 32px 24px 72px; }
  .doc-back { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); text-decoration: none; font-size: 13px; margin-bottom: 18px; }
  .doc-back:hover { color: var(--brand); }
  h1 { font-size: 26px; line-height: 1.3; margin: 0 0 10px; letter-spacing: -0.01em; }
  h2 { font-size: 18px; margin: 42px 0 12px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }
  h3 { font-size: 15px; margin: 24px 0 8px; }
  p, li { color: var(--ink-2); }
  .lede { font-size: 15px; color: var(--ink-2); margin: 0 0 18px; }
  .meta { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 24px; }
  .meta span { background: var(--panel); border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; font-size: 12.5px; color: var(--muted); }
  .meta b { color: var(--ink); font-weight: 600; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); padding: 18px 20px; margin: 16px 0; }
  table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; font-size: 13px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { background: #fafbfc; font-weight: 600; color: var(--ink); white-space: nowrap; }
  tr:last-child td { border-bottom: 0; }
  /* 路径与格式标签不折行：断成 "/data/intern ships.json" 既难读也容易看错 */
  td:first-child { white-space: nowrap; }
  td.num { text-align: right; white-space: nowrap; color: var(--muted); font-variant-numeric: tabular-nums; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; background: var(--brand-soft); color: #1f3bbd; padding: 1px 6px; border-radius: 5px; word-break: break-all; }
  pre { background: #14171f; color: #e6e8ee; border-radius: var(--radius); padding: 16px 18px; overflow-x: auto; font-size: 12.5px; line-height: 1.7; }
  pre code { background: none; color: inherit; padding: 0; }
  .tag { display: inline-block; font-size: 11.5px; padding: 1px 8px; border-radius: 999px; background: var(--ok-soft); color: var(--ok); white-space: nowrap; }
  .tag-warn { background: var(--warn-soft); color: var(--warn); }
  .table-scroll { overflow-x: auto; }
  /* 路径列 nowrap 后会在窄屏吃光宽度，把「说明」压成一个字一行。
     给表格一个宽度下限，横向滚动交给外层 .table-scroll，而不是牺牲正文可读性 */
  .endpoints-table { min-width: 780px; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
  .foot { margin-top: 48px; padding-top: 20px; border-top: 1px solid var(--line); font-size: 12.5px; color: var(--muted); }
  @media (max-width: 720px) { .doc-wrap { padding: 24px 16px 56px; } h1 { font-size: 22px; } }
</style>
</head>
<body>
<main class="doc-wrap">
  <a class="doc-back" href="/">← 返回岗位列表</a>
  <h1>公开数据接口</h1>
  <p class="lede">本站把整理好的校招与实习岗位数据以静态 JSON 形式开放读取，<b>无需申请、无需鉴权</b>。所有地址相对站点根路径，可直接用 <code>curl</code>、<code>fetch</code> 或任意 HTTP 客户端拉取。</p>

  <div class="meta">
    <span>接口版本 <b>${esc(index.api)}</b></span>
    <span>数据截至 <b>${esc(dateText)}</b></span>
    <span>校招岗位 <b>${index.counts.jobs.toLocaleString('zh-CN')}</b></span>
    <span>实习岗位 <b>${index.counts.internships.toLocaleString('zh-CN')}</b></span>
    <span>企业 <b>${companies.toLocaleString('zh-CN')}</b></span>
  </div>

  <h2>快速开始</h2>
  <p>先拉接口清单，拿到当前端点、行数与数据时间，再决定要拉哪些文件：</p>
<pre><code>curl -s ${SITE}/data/index.json</code></pre>
  <p>列表类数据是<b>列式紧凑编码</b>（<code>rows-v2</code> 或 <code>rows-v3</code>，以 <code>index.json</code> 里的 <code>format</code> 为准），体积比普通 JSON 小一半以上，但需要解码器才能还原成对象数组。解码器同时支持两个版本，调用方式相同：</p>
<pre><code>import { decodeRows } from '${SITE}/scripts/lib/rows-codec.mjs';

const payload = await (await fetch('${SITE}/data/jobs.json')).json();
const rows = decodeRows(payload);
console.log(rows[0].company, rows[0].positions);</code></pre>
  <p>其余端点（详情分片、聚合统计、题库、面经、变更记录）都是普通 JSON，解析后即可直接使用：</p>
<pre><code>const detail = await (await fetch('${SITE}/data/jobs-detail-0.json')).json();
const one = detail[rows[0].id]; // 详情分片是「岗位 id → 详情」的 map
console.log(one.sourceUrl);</code></pre>

  <h2>端点清单</h2>
  <div class="table-scroll">
    <table class="endpoints-table">
      <thead>
        <tr><th>路径</th><th>内容</th><th>格式</th><th class="num">条目</th><th class="num">体积</th><th>说明</th></tr>
      </thead>
      <tbody>
${endpointRows}
      </tbody>
    </table>
  </div>
  <p style="font-size:12.5px;color:var(--muted);margin-top:10px">体积为未压缩原始大小；实际传输经 CDN 压缩后约为其 1/4 ~ 1/3。<code>rows-vN</code> 端点必须用上文的解码器，否则拿到的是列索引而非字段值。</p>

  <h2>岗位字段说明</h2>
  <div class="table-scroll">
    <table>
      <thead><tr><th>字段</th><th>含义</th></tr></thead>
      <tbody>
${fieldRows}
      </tbody>
    </table>
  </div>

  <h2>缓存与更新</h2>
  <ul>
    <li>数据默认 <b>5 分钟</b> 客户端缓存 + 后台校验；响应头带 <code>ETag</code>，建议用条件请求（<code>If-None-Match</code>）而不是定时全量重拉。</li>
    <li>需要增量同步时，优先读 <code>/data/changelog.json</code>（相对上一日的新增与移除），比全量拉列表便宜得多。</li>
    <li><code>/data/index.json</code> 中的 <code>asOf</code> 是数据内容本身的生成时间，可直接作为「数据新鲜度」展示给用户。</li>
    <li>跨域读取已开启（<code>Access-Control-Allow-Origin: *</code>），浏览器端可直接 <code>fetch</code> 与 <code>import</code>。</li>
  </ul>

  <h2>使用约定</h2>
  <ul>
${index.notes.map((n) => `    <li>${esc(n)}</li>`).join('\n')}
    <li>引用时请注明来源「校招信息查询」，并链接回对应企业页或原始公告，便于读者核对。</li>
    <li>请勿高频轮询；数据每日更新，按小时级甚至天级频率重拉即可。</li>
  </ul>

  <h2>变更记录</h2>
  <p>接口结构在未来版本中保持向后兼容；如需破坏性调整，会先在 <code>/data/index.json</code> 中提升 <code>api</code> 版本号，并在一段时间内同时提供旧格式。请以该字段判断兼容性，而不是以日期判断。</p>

  <p class="foot">本页由构建脚本根据当前数据自动生成，统计数字随每日抓取更新。数据整理自企业公开招聘公告，版权归原发布方所有。</p>
</main>
</body>
</html>
`;

let apiHtmlChanged = false;
if (distExists) {
  apiHtmlChanged = await writeIfChanged(path.join(DIST, 'api.html'), html);
  await mkdir(path.join(DIST, 'data'), { recursive: true });
  await writeIfChanged(path.join(DIST, 'data', 'index.json'), indexText);
}

const totalBytes = endpoints.reduce((sum, e) => sum + e.bytes, 0);
console.log(
  `接口文档已生成：${endpoints.length} 个端点 / 合计 ${kb(totalBytes)} / 数据截至 ${dateText}` +
    `${indexChanged ? '' : '（index.json 无变化）'}${distExists ? ' → dist/api.html' : '（dist/ 不存在，跳过 api.html）'}`,
);