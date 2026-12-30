/**
 * 自建数据源覆盖率报表：以飞书汇总表为基准，量化"去掉他人数据源"后自建源还差多少
 *
 * 口径（按公司数）：
 *   基准 = 最终数据里仍来自飞书表的行（无 source 字段）
 *   自建 = source 为 official / public / notice 的行
 *   覆盖 = 自建公司在基准公司集合里命中的比例
 *   在招基准 = 基准里近 ACTIVE_DAYS 天有更新、或截止日未过的公司
 *
 * 用法: node scripts/coverage-report.mjs
 * 输出: data/coverage-report.json（当日快照），历史追加到 data/coverage-history.json
 * 失败处理: 报表是观测项，失败只告警不阻塞部署
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRows } from './export-data.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');

const OWN_SOURCES = new Set(['official', 'public', 'notice']);
const ACTIVE_DAYS = 30;
const HISTORY_LIMIT = 180;

const beijingDate = (value = new Date()) =>
  new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

// 与 export-data.mjs 的去重口径一致：公司主体名（去掉 - 与括号后缀、空白、大小写）
const companyKey = (name) => String(name || '').split(/[-－(（]/)[0].trim().replace(/\s+/g, '').toLowerCase();
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

async function readRows(tableKey) {
  const payload = JSON.parse(await readFile(path.join(DATA_DIR, `${tableKey}.json`), 'utf8'));
  return decodeRows(payload);
}

async function main() {
  let rows = [];
  for (const key of ['jobs', 'internships']) {
    try {
      rows = rows.concat(await readRows(key));
    } catch (e) {
      console.log(`::warning::覆盖率报表跳过：${key}.json 读取失败（${e.message}）`);
      return;
    }
  }

  const today = beijingDate();
  const activeSince = beijingDate(Date.now() - ACTIVE_DAYS * 86400 * 1000);

  const ownCompanies = new Set();
  const baseCompanies = new Set();
  const baseActive = new Set();
  let ownRows = 0;
  let baseRows = 0;
  let ownPositions = 0;

  for (const r of rows) {
    const key = companyKey(r.company);
    if (!key) continue;
    if (OWN_SOURCES.has(r.source)) {
      ownRows += 1;
      ownPositions += r.positionCount ?? (r.positions || []).length;
      ownCompanies.add(key);
    } else {
      baseRows += 1;
      baseCompanies.add(key);
      const updatedRecent = Boolean(r.updatedAt) && r.updatedAt >= activeSince;
      const deadlineOpen = Boolean(r.deadline) && r.deadline >= today;
      if (updatedRecent || deadlineOpen) baseActive.add(key);
    }
  }

  let covered = 0;
  for (const k of baseCompanies) if (ownCompanies.has(k)) covered += 1;
  let activeCovered = 0;
  for (const k of baseActive) if (ownCompanies.has(k)) activeCovered += 1;

  const report = {
    generatedAt: new Date().toISOString(),
    date: today,
    activeWindowDays: ACTIVE_DAYS,
    own: { companies: ownCompanies.size, rows: ownRows, positions: ownPositions },
    baseline: { companies: baseCompanies.size, rows: baseRows, activeCompanies: baseActive.size },
    coveredCompanies: covered,
    coveragePct: pct(covered, baseCompanies.size),
    activeCoveredCompanies: activeCovered,
    activeCoveragePct: pct(activeCovered, baseActive.size),
  };
  await writeFile(path.join(DATA_DIR, 'coverage-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  // 历史趋势：同一天重复运行覆盖当日记录
  let history = [];
  try {
    history = JSON.parse(await readFile(path.join(DATA_DIR, 'coverage-history.json'), 'utf8'));
  } catch { /* 首次 */ }
  if (!Array.isArray(history)) history = [];
  const entry = {
    date: today,
    ownCompanies: report.own.companies,
    ownRows,
    baselineCompanies: report.baseline.companies,
    baselineRows: baseRows,
    activeCompanies: report.baseline.activeCompanies,
    activeCoveredCompanies: activeCovered,
    coveragePct: report.coveragePct,
    activeCoveragePct: report.activeCoveragePct,
  };
  history = history
    .filter((h) => h.date !== today)
    .concat(entry)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_LIMIT);
  await writeFile(path.join(DATA_DIR, 'coverage-history.json'), JSON.stringify(history, null, 2) + '\n', 'utf8');

  process.stdout.write('自建源覆盖率（基准=飞书表）：\n');
  process.stdout.write(`  公司数：自建 ${report.own.companies} / 基准 ${report.baseline.companies}，命中 ${covered}（${report.coveragePct}%）\n`);
  process.stdout.write(`  在招基准（近 ${ACTIVE_DAYS} 天有更新或有未截止截止日）：${report.baseline.activeCompanies} 家，自建命中 ${activeCovered}（${report.activeCoveragePct}%）\n`);
  process.stdout.write(`  条数：自建 ${ownRows} 条 / ${ownPositions} 个岗位，基准 ${baseRows} 条\n`);
  process.stdout.write('  → coverage-report.json / coverage-history.json 已更新\n');
}

main().catch((err) => {
  console.log(`::warning::覆盖率报表生成失败：${err.message}`);
});
