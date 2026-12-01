/* 数据新鲜度看门狗（配合 .github/workflows/watchdog.yml）
 *
 * 为什么需要：schedule 被调度器丢单时不会留下任何 run，主流程里的失败告警也就不会触发，
 * 站点会静默停更（2026-11-25、2026-11-30 各丢过一整天）。这里不看「几点跑」，只看
 * 「数据还新鲜吗」：线上 index.json 的 asOf 超过阈值就补跑一次主流水线。
 *
 * 两个保护，避免误触发：
 * 1. 读不到线上数据（网络抖动、站点短暂 5xx）不补跑；
 * 2. 最近 MIN_GAP_MINUTES 内已有主流程运行时也不补跑，避免和正在跑的流水线撞车。
 */
import { appendFileSync } from 'node:fs';

const INDEX_URL = process.env.INDEX_URL || 'https://campus-jobs.pages.dev/data/index.json';
const MAX_AGE_HOURS = Number(process.env.MAX_AGE_HOURS || 30);
const MIN_GAP_MINUTES = Number(process.env.MIN_GAP_MINUTES || 60);
const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GH_TOKEN;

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
console.log(`asOf=${asOf ?? '缺失'}，距今 ${shownAge}（阈值 ${MAX_AGE_HOURS} 小时）`);

if (!(ageHours > MAX_AGE_HOURS)) decide(false, `数据仍新鲜（${shownAge}），无需补跑`);

const last = await lastRun();
if (last) {
  console.log(`最近一次主流程：${last.minutes.toFixed(0)} 分钟前，状态 ${last.state}/${last.conclusion ?? '-'}`);
  if (last.minutes < MIN_GAP_MINUTES) {
    decide(false, `主流程 ${Math.round(last.minutes)} 分钟前刚跑过，等它自己跑完`);
  }
} else {
  console.log('未能获取最近运行记录，按过期处理');
}

decide(true, `数据已 ${shownAge} 未更新，需要补跑`);
