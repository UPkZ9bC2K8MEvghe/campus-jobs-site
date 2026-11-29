/**
 * 企业历年春秋招批次归档（第一阶段：只采集，不做统计展示）。
 *
 * 背景：经核实，当前项目没有任何跨年度的历史岗位快照——jobs.json/internships.json 只是
 * 当前这一届的实时快照，changelog.json 只对比"今天 vs 上一次构建"且各类目最多保留 80 条会被
 * 覆盖，不构成可追溯的历史档案。因此现在无法真实统计出"某企业去年/前年春招从几月开始"，只能从
 * 现在开始采集，积累 1~2 个完整招聘季后才能统计（见 scripts/preview-batch-history.mjs 与
 * README「历年春秋招月份统计」一节）。
 *
 * 用法：
 *   node scripts/build-batch-history.mjs
 * 建议接入每日构建流程（npm run build，在 validate-data 之后执行，依赖已校验过的
 * jobs.json/internships.json）。本次任务只要求脚本写好、能正确运行、并实际跑一次生成初始
 * 归档数据，不需要改 GitHub Actions 工作流。
 *
 * 输出：data/history/batch-observations.jsonl（JSON Lines，按天追加，不覆盖），
 * 每行一条观测记录：{ observedDate, companyKey, companyName, batch, gradYears, ownership, industries }
 *
 * 去重：同一天同一公司同一批次只记一条，键为 (observedDate, companyKey, batch)。
 * 追加前会读取当天已有记录做比对，重复跑这个脚本不会在同一天里产生重复行。
 */
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRows } from './lib/rows-codec.mjs';
import { companyKey } from './lib/collapse-by-company.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const HISTORY_FILE = path.join(HISTORY_DIR, 'batch-observations.jsonl');

// 与 export-data.mjs 的 beijingDate 保持一致：观测日期按北京时间取整天，
// 避免 CI runner 用 UTC 跑出"昨天"的日期，导致同一个北京时间的工作日被拆成两天记录。
function beijingDate(value = new Date()) {
  return new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function loadTableRows(key) {
  try {
    const payload = JSON.parse(await readFile(path.join(DATA_DIR, `${key}.json`), 'utf8'));
    return decodeRows(payload);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

async function loadExistingKeysForDate(observedDate) {
  const keys = new Set();
  let text = '';
  try {
    text = await readFile(HISTORY_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return keys; // 首次运行，文件还不存在
    throw e;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 跳过坏行，不让历史文件里偶尔出现的坏数据中断采集
    }
    if (rec.observedDate === observedDate) {
      keys.add(`${rec.observedDate}|${rec.companyKey}|${rec.batch}`);
    }
  }
  return keys;
}

// 把一行（已按公司合并）展开成"公司 × 批次"的观测记录；没有批次标签的行无法归档到任何批次，跳过
function buildObservations(rows, observedDate) {
  const out = [];
  for (const row of rows) {
    const company = String(row.company || '').trim();
    if (!company) continue;
    const key = companyKey(company);
    if (!key) continue;
    const batches = (row.batches || []).filter(Boolean);
    for (const batch of batches) {
      out.push({
        observedDate,
        companyKey: key,
        companyName: company,
        batch,
        gradYears: [...(row.gradYears || [])].sort((a, b) => a - b),
        ownership: row.ownership || '',
        industries: [...(row.industries || [])],
      });
    }
  }
  return out;
}

async function main() {
  await mkdir(HISTORY_DIR, { recursive: true });
  const observedDate = beijingDate();

  const [jobs, internships] = await Promise.all([loadTableRows('jobs'), loadTableRows('internships')]);
  const allRows = [...jobs, ...internships];
  if (!allRows.length) {
    console.log('⚠ jobs.json / internships.json 为空或缺失，跳过本次批次归档（不写入任何记录）');
    return;
  }

  const candidates = buildObservations(allRows, observedDate);
  const existingKeys = await loadExistingKeysForDate(observedDate);

  const seenThisRun = new Set(); // 同一轮内（如 jobs/internships 都有同名同批次）也只记一条
  const fresh = [];
  for (const obs of candidates) {
    const key = `${obs.observedDate}|${obs.companyKey}|${obs.batch}`;
    if (existingKeys.has(key) || seenThisRun.has(key)) continue;
    seenThisRun.add(key);
    fresh.push(obs);
  }

  if (!fresh.length) {
    console.log(`→ ${observedDate} 的观测记录已存在（${existingKeys.size} 条），本次无新增`);
    return;
  }

  const lines = fresh.map((obs) => JSON.stringify(obs)).join('\n') + '\n';
  await appendFile(HISTORY_FILE, lines, 'utf8');
  console.log(`→ 已追加 ${fresh.length} 条观测记录到 data/history/batch-observations.jsonl（观测日期 ${observedDate}）`);
  console.log(`  本次处理 jobs ${jobs.length} 行 + internships ${internships.length} 行，涉及 ${new Set(fresh.map((o) => o.companyKey)).size} 家公司`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('批次归档失败:', err);
    process.exitCode = 1;
  });
}

export { buildObservations, beijingDate };
