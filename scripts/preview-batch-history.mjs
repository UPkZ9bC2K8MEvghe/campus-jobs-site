/**
 * 历年春秋招月份规律——只读预览脚本（第一阶段：数据积累中）。
 *
 * 基于 data/history/batch-observations.jsonl 里已累积的观测记录，按"公司 + 批次"分组，
 * 统计观测到的月份分布。这是一个只读脚本，不修改任何数据文件，也不被 npm run build 调用，
 * 纯粹用来人工检查采集进度 / 预览将来统计会长什么样。
 *
 * 判断规则（诚实对待"数据不够就是不够"，不编造规律）：
 *   - 某公司某批次的观测天数跨度（最早观测日 ~ 最晚观测日）不足 30 天：
 *       → "数据积累中，暂无法判断规律"
 *   - 跨度覆盖不足一个完整季度（按 90 天近似）或只出现在同一个月份：
 *       → 同样视为数据不足，不给出规律性结论
 *   - 跨度 ≥ 90 天且观测到过不止一个月份：
 *       → "该公司该批次历史上主要出现在 X月-Y月"（取观测到的最早/最晚月份）
 *
 * 用法：node scripts/preview-batch-history.mjs [--company=关键词] [--limit=20]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history', 'batch-observations.jsonl');

const MIN_SPAN_DAYS = 30;       // 跨度不足 30 天：数据积累中
const FULL_SEASON_SPAN_DAYS = 90; // 跨度达到约一个季度才可能谈"规律"

const args = Object.fromEntries(process.argv.slice(2).map((s) => {
  const m = s.match(/^--([^=]+)(?:=(.*))?$/);
  return m ? [m[1], m[2] ?? true] : [s, true];
}));
const companyFilter = args.company ? String(args.company) : '';
const limit = Number(args.limit) || 20;

async function loadObservations() {
  let text = '';
  try {
    text = await readFile(HISTORY_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

function daysBetween(a, b) {
  const da = new Date(`${a}T00:00:00Z`);
  const db = new Date(`${b}T00:00:00Z`);
  return Math.round((db - da) / 86400000);
}

function summarize(records) {
  const dates = [...new Set(records.map((r) => r.observedDate))].sort();
  const months = [...new Set(dates.map((d) => Number(d.slice(5, 7))))].sort((a, b) => a - b);
  const spanDays = dates.length ? daysBetween(dates[0], dates[dates.length - 1]) : 0;
  const enoughData = spanDays >= FULL_SEASON_SPAN_DAYS && months.length > 1;
  return {
    observationDays: dates.length,
    firstDate: dates[0],
    lastDate: dates[dates.length - 1],
    spanDays,
    months,
    enoughData,
  };
}

async function main() {
  const records = await loadObservations();
  if (!records.length) {
    console.log('暂无任何观测记录——data/history/batch-observations.jsonl 还不存在或为空。');
    console.log('请先运行 node scripts/build-batch-history.mjs 采集第一天的数据。');
    return;
  }

  const groups = new Map(); // key: companyKey|batch
  for (const r of records) {
    if (companyFilter && !String(r.companyName || '').includes(companyFilter) && !String(r.companyKey || '').includes(companyFilter)) continue;
    const key = `${r.companyKey}|${r.batch}`;
    if (!groups.has(key)) groups.set(key, { companyName: r.companyName, batch: r.batch, records: [] });
    groups.get(key).records.push(r);
  }

  const totalDays = new Set(records.map((r) => r.observedDate)).size;
  console.log(`历史观测记录共 ${records.length} 条，覆盖 ${totalDays} 个观测日，涉及 ${groups.size} 个"公司+批次"组合。`);
  console.log(`判断阈值：跨度 < ${MIN_SPAN_DAYS} 天视为积累中；跨度 ≥ ${FULL_SEASON_SPAN_DAYS} 天且出现过不止 1 个月份才给出规律结论。\n`);

  let enoughCount = 0;
  let shown = 0;
  for (const [, g] of groups) {
    const s = summarize(g.records);
    if (s.enoughData) {
      enoughCount += 1;
      console.log(`✓ ${g.companyName} · ${g.batch}：该公司该批次历史上主要出现在 ${s.months[0]}月-${s.months[s.months.length - 1]}月` +
        `（观测 ${s.observationDays} 天，跨度 ${s.spanDays} 天，${s.firstDate} ~ ${s.lastDate}）`);
      shown += 1;
    } else if (shown < limit) {
      console.log(`· ${g.companyName} · ${g.batch}：数据积累中，暂无法判断规律` +
        `（观测 ${s.observationDays} 天，跨度 ${s.spanDays} 天，首次 ${s.firstDate}）`);
      shown += 1;
    }
    if (shown >= limit && enoughCount === 0) break; // 没有足够数据的组合太多时，预览阶段只打印前 limit 条，避免刷屏
  }

  console.log(`\n共 ${groups.size} 个"公司+批次"组合，其中 ${enoughCount} 个已积累到可给出规律结论的程度，` +
    `${groups.size - enoughCount} 个仍在"数据积累中"。`);
  if (!enoughCount) {
    console.log('这是预期中的结果：采集刚开始，还没有任何组合跨度达到一个完整季度，不是 bug。');
  }
}

main().catch((err) => {
  console.error('预览失败:', err);
  process.exitCode = 1;
});
