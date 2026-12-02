/* 数据新鲜度看门狗（配合 .github/workflows/watchdog.yml）
 *
 * 为什么需要：schedule 被调度器丢单时不会留下任何 run，主流程里的失败告警也就不会触发，
 * 站点会静默停更（2026-11-25、2026-11-30、2026-12-02 都丢过一整天）。这里不看「几点跑」，
 * 只看「数据还新不新鲜」，两条判据命中任一就补跑：
 *   A. 数据距今超过 MAX_AGE_HOURS（兜底，防止判据 B 本身出问题）
 *   B. 北京时间已过 MIN_HOUR_BJ 点，但线上仍不是「今天」的批次 —— 主判据。
 *      2026-12-02 漏救就是因为只看了「多少小时」：数据才 16 小时没到 30，却已经是昨天的。
 *
 * 两个保护，避免误触发：
 * 1. 读不到线上数据（网络抖动、站点短暂 5xx）不补跑；
 * 2. 最近 MIN_GAP_MINUTES 内已有主流程运行时也不补跑，避免和正在跑的流水线撞车。
 */
import { appendFileSync } from 'node:fs';

const INDEX_URL = process.env.INDEX_URL || 'https://campus-jobs.pages.dev/data/index.json';
const MAX_AGE_HOURS = Number(process.env.MAX_AGE_HOURS || 26);
const MIN_HOUR_BJ = Number(process.env.MIN_HOUR_BJ || 12);
const MIN_GAP_MINUTES = Number(process.env.MIN_GAP_MINUTES || 60);
const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GH_TOKEN;
const BJ_OFFSET_MS = 8 * 3600 * 1000;

function output(key, value) {
  console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

function decide(stale, reason) {
  console.log(`结论：${reason}`);
  output('stale', stale ? 'true' : 'false');
  output('reason', reason.replace(/\s+/g, ' ').slice(0, 200));
  process.exit(0);
}

async function loadIndex() {
  const res = await fetch(INDEX_URL, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 最近一次主流程运行距现在多少分钟；取不到就返回 null（按过期处理） */
async function lastRun() {
  if (!TOKEN || !REPO) return null;
  try {
    const res = await fetch(`${API}/repos/${REPO}/actions/workflows/fetch-campus-jobs.yml/runs?per_page=1`, {
      headers: { Authorization: `token ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      console.log(`读取最近运行失败：HTTP ${res.status}（忽略，继续判断）`);
      return null;
    }
    const run = (await res.json()).workflow_runs?.[0];
    if (!run) return null;
    return {
      minutes: (Date.now() - new Date(run.created_at).getTime()) / 60000,
      state: run.status,
      conclusion: run.conclusion,
    };
  } catch (e) {
    console.log(`读取最近运行异常：${e.message}（忽略，继续判断）`);
    return null;
  }
}

let data;
try {
  data = await loadIndex();
} catch (e) {
  decide(false, `线上数据读取失败（${e.message}），本轮不补跑`);
}

const asOf = data?.asOf;
const ageHours = asOf ? (Date.now() - new Date(asOf).getTime()) / 3.6e6 : Infinity;
const shownAge = Number.isFinite(ageHours) ? `${ageHours.toFixed(1)} 小时` : '未知';

// 按北京时间的「日期」判断，而不是只看「多少小时前」：
// 2026-12-02 那次就是这么漏掉的 —— 数据才 16 小时（没到 30 小时阈值），
// 但已经是昨天的批次，白天看到的全是旧数据。
const bjNow = new Date(Date.now() + BJ_OFFSET_MS);
const todayBj = bjNow.toISOString().slice(0, 10);
const hourBj = bjNow.getUTCHours();
const asOfBj = asOf ? new Date(new Date(asOf).getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10) : '缺失';
console.log(`线上数据日期（北京）=${asOfBj}，今天（北京）=${todayBj} ${hourBj} 点，数据距今 ${shownAge}`);

const tooOld = ageHours > MAX_AGE_HOURS;
const missingToday = asOfBj !== todayBj && hourBj >= MIN_HOUR_BJ;

if (!tooOld && !missingToday) {
  const why = asOfBj === todayBj ? '已是今天（北京）的批次' : `北京 ${hourBj} 点，未到 ${MIN_HOUR_BJ} 点门槛`;
  decide(false, `无需补跑：${why}，数据 ${shownAge}`);
}
if (tooOld) console.log(`判据 A 命中：数据已 ${shownAge}，超过 ${MAX_AGE_HOURS} 小时兜底线`);
if (missingToday) console.log(`判据 B 命中：北京 ${hourBj} 点，最新数据仍是 ${asOfBj}，不是今天 ${todayBj}`);

const last = await lastRun();
if (last) {
  console.log(`最近一次主流程：${last.minutes.toFixed(0)} 分钟前，状态 ${last.state}/${last.conclusion ?? '-'}`);
  if (last.minutes < MIN_GAP_MINUTES) {
    decide(false, `主流程 ${Math.round(last.minutes)} 分钟前刚跑过，等它自己跑完`);
  }
} else {
  console.log('未能获取最近运行记录，按过期处理');
}

decide(true, `需要补跑：线上数据 ${asOfBj}（北京），已 ${shownAge}，现在北京 ${todayBj} ${hourBj} 点`);
