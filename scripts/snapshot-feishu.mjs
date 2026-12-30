/**
 * 飞书多维表格原始记录每日快照（第三方数据源断供的第一道防线）
 *
 * 把「26、27校招汇总表」校招/实习两张表和央国企名录表的原始 records 原样存到
 * data/feishu-raw/YYYY-MM-DD.json.gz（不做字段归一化），即使表格被删或权限被收回，
 * 也能凭快照完整重建站点数据。
 *
 * 用法: node scripts/snapshot-feishu.mjs
 * 凭证: FEISHU_APP_ID / FEISHU_APP_SECRET（环境变量或 .env.local，与 export-data.mjs 同源）
 * 保留: 仓库内保留最近 SNAPSHOT_KEEP_DAYS 天（默认 7），更早的由
 *       scripts/archive-to-release.mjs 上传到 GitHub Release 后从仓库删除
 * 失败处理: 飞书不可用只打告警不退出非 0，避免快照环节拖垮整条流水线（export-data 有独立的断源兜底）
 */
import { mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_TOKEN, TABLES, SOE_TABLE, feishuTenantToken } from './export-data.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RAW_DIR = path.resolve(__dirname, '..', 'data', 'feishu-raw');
const RELEASE_TAG = 'feishu-raw-archive';
const KEEP_DAYS = Math.max(1, Number(process.env.SNAPSHOT_KEEP_DAYS) || 7);

const beijingDate = (value = new Date()) =>
  new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

async function fetchRawTable(appToken, tableId) {
  const items = [];
  let pageToken = '';
  for (let page = 0; page < 60; page += 1) {
    const qs = new URLSearchParams({ page_size: '500' });
    if (pageToken) qs.set('page_token', pageToken);
    const res = await fetch(`https://open.feishu.cn/open-apis/bitable/v1/apps/${BASE_TOKEN}/tables/${tableId}/records?${qs}`, {
      headers: { Authorization: `Bearer ${appToken}` },
      signal: AbortSignal.timeout(60000),
    });
    const j = await res.json();
    if (j.code !== 0) throw new Error(`bitable ${tableId}: ${j.msg || j.code}`);
    items.push(...(j.data.items || []));
    if (!j.data.has_more || !j.data.page_token) break;
    pageToken = j.data.page_token;
  }
  return items;
}

async function rebuildIndex(today, todayCounts) {
  let names;
  try {
    names = (await readdir(RAW_DIR)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(n)).sort().reverse();
  } catch { names = []; }
  const prev = await readFile(path.join(RAW_DIR, 'index.json'), 'utf8').then(JSON.parse).catch(() => null);
  const prevByDate = new Map((prev?.snapshots || []).map((s) => [s.date, s]));
  const snapshots = [];
  for (const name of names) {
    const date = name.slice(0, 10);
    const s = await stat(path.join(RAW_DIR, name));
    const base = date === today ? { counts: todayCounts } : (prevByDate.get(date) || {});
    snapshots.push({ ...base, date, bytes: s.size, kb: Math.round(s.size / 1024) });
  }
  await writeFile(path.join(RAW_DIR, 'index.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    keepDays: KEEP_DAYS,
    note: '飞书多维表格原始 records 每日快照（jobs / internships / soe，gzip 后的 JSON）。仓库内只保留最近 keepDays 天，更早的在 GitHub Release 的 feishu-raw-archive 里。',
    releaseTag: RELEASE_TAG,
    count: snapshots.length,
    snapshots,
  }, null, 2) + '\n');
  return snapshots;
}

async function main() {
  let appToken = null;
  try {
    appToken = await feishuTenantToken();
  } catch (e) {
    console.log(`::warning::飞书原始快照跳过：应用凭证获取失败（${e.message}）`);
    return;
  }
  if (!appToken) {
    console.log('::warning::飞书原始快照跳过：未配置 FEISHU_APP_ID / FEISHU_APP_SECRET');
    return;
  }

  const tableDefs = [
    ...TABLES.map((t) => ({ key: t.key, tableId: t.tableId })),
    { key: 'soe', tableId: SOE_TABLE },
  ];
  const tables = {};
  const counts = {};
  for (const def of tableDefs) {
    const items = await fetchRawTable(appToken, def.tableId);
    tables[def.key] = { tableId: def.tableId, count: items.length, items };
    counts[def.key] = items.length;
    process.stdout.write(`  快照 ${def.key}: ${items.length} 条\n`);
  }

  const date = beijingDate();
  const payload = { v: 1, date, fetchedAt: new Date().toISOString(), baseToken: BASE_TOKEN, counts, tables };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 });
  await mkdir(RAW_DIR, { recursive: true });
  await writeFile(path.join(RAW_DIR, `${date}.json.gz`), gz);
  const snapshots = await rebuildIndex(date, counts);
  process.stdout.write(`→ 飞书原始快照 ${date}.json.gz（${Math.round(gz.length / 1024)} KB）：${JSON.stringify(counts)}\n`);
  const cutoff = beijingDate(Date.now() - KEEP_DAYS * 86400 * 1000);
  const expired = snapshots.filter((s) => s.date < cutoff);
  if (expired.length) {
    process.stdout.write(`→ 有 ${expired.length} 个快照超出 ${KEEP_DAYS} 天，等 archive-to-release.mjs 上传到 Release 后清理\n`);
  }
}

main().catch((err) => {
  // 快照失败不阻塞主流水线（export-data.mjs 另有断源兜底），但要在 CI 里明显告警
  console.log(`::warning::飞书原始快照失败：${err.message}`);
});
