/**
 * 批次观测流水的按月压缩归档。
 *
 * 背景：data/history/batch-observations.jsonl 每天全量追加约 1 万行（2 MB），
 * 一年约 770 MB，会先撞上 GitHub 1 GB 仓库软限制，再拖慢每天的构建与部署。
 *
 * 策略：当月的记录保持明文 .jsonl（随时可查、可 grep），已过月份压成
 * batch-observations-YYYY-MM.jsonl.gz（约原体积 1/10）。数据一行不丢，
 * 只是把「近期」和「已封存」分开放，按月各一个文件也方便单独取用。
 *
 * 幂等：同一个月重复运行时，会先读回已有的 .gz 合并去重（键为
 * observedDate|companyKey|batch），不会产生重复行。
 *
 * 安全性：先把每个月的 .gz 全部写成功，才重写明文文件；任一步失败则明文
 * 原样保留，下次重试即可，不会出现「压了一半、明文已清」的丢数据状态。
 * .gz 损坏时直接抛错而不是静默覆盖，避免把仅存的一份存档写掉。
 *
 * 用法：node scripts/compact-history.mjs
 * 已接入 npm run build（在 build-batch-history 之后执行）。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_DIR = path.resolve(__dirname, '..', 'data', 'history');
const MAIN_FILE = path.join(HISTORY_DIR, 'batch-observations.jsonl');

// 与 build-batch-history.mjs 的 beijingDate 保持一致：月份边界按北京时间算，
// 否则 UTC 下每月最后一天会被错切到上个月
function beijingMonth(value = new Date()) {
  return new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 7);
}

function recKey(r) {
  return `${r.observedDate}|${r.companyKey}|${r.batch}`;
}

function byRec(a, b) {
  if (a.observedDate !== b.observedDate) return a.observedDate.localeCompare(b.observedDate);
  if (a.companyKey !== b.companyKey) return a.companyKey.localeCompare(b.companyKey);
  return String(a.batch || '').localeCompare(String(b.batch || ''));
}

function parseLines(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && rec.observedDate) out.push(rec);
    } catch { /* 跳过坏行，不让一条坏数据卡住整月归档 */ }
  }
  return out;
}

async function readTextIfExists(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function readGzIfExists(file) {
  try {
    return parseLines(gunzipSync(await readFile(file)).toString('utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${path.basename(file)} 读取失败（可能已损坏，为免覆盖现存存档已中止）：${e.message}`);
  }
}

async function main() {
  const text = await readTextIfExists(MAIN_FILE);
  if (text === null) {
    console.log('⚠ data/history/batch-observations.jsonl 不存在，跳过月度压缩');
    return;
  }

  const records = parseLines(text);
  if (!records.length) {
    console.log('→ 观测流水为空，跳过月度压缩');
    return;
  }

  const current = beijingMonth();
  const byMonth = new Map();
  for (const r of records) {
    const m = r.observedDate.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(r);
  }

  const sealed = [...byMonth.keys()].filter((m) => m < current).sort();
  if (!sealed.length) {
    console.log(`→ 没有已封存的月份（当前 ${current}，明文 ${records.length} 条），无需压缩`);
    return;
  }

  await mkdir(HISTORY_DIR, { recursive: true });

  // 第一阶段：逐月写 .gz。全部成功后才进入第二阶段
  const written = [];
  for (const month of sealed) {
    const name = `batch-observations-${month}.jsonl.gz`;
    const target = path.join(HISTORY_DIR, name);
    const merged = new Map();
    for (const r of (await readGzIfExists(target)) || []) merged.set(recKey(r), r);
    const before = merged.size;
    for (const r of byMonth.get(month)) {
      const k = recKey(r);
      if (!merged.has(k)) merged.set(k, r);
    }
    const lines = [...merged.values()].sort(byRec).map((r) => JSON.stringify(r)).join('\n') + '\n';
    const gz = gzipSync(Buffer.from(lines, 'utf8'), { level: 9 });
    await writeFile(target, gz);
    written.push({ month, name, count: merged.size, added: merged.size - before, bytes: gz.length });
  }

  // 第二阶段：重写明文，只留当月及以后的记录（已封存月份的内容已在 .gz 里落盘）
  const keep = records.filter((r) => r.observedDate.slice(0, 7) >= current);
  await writeFile(MAIN_FILE, keep.map((r) => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''), 'utf8');

  const saved = written.reduce((n, w) => n + w.bytes, 0);
  console.log(`→ 已封存 ${written.length} 个月到 data/history/（合计 ${(saved / 1024).toFixed(1)} KB）`);
  for (const w of written) {
    console.log(`   ${w.name}  ${w.count} 条${w.added ? `（本次合并 +${w.added}）` : '（无新增，仅校验）'}  ${(w.bytes / 1024).toFixed(1)} KB`);
  }
  console.log(`   明文保留 ${keep.length} 条（${current} 及以后）`);
}

main().catch((err) => {
  console.error('月度压缩失败:', err.message);
  process.exitCode = 1;
});