/* 流水线失败的兜底告警
 *
 * merge-shards 的告警只在「跑完了但有源异常」时触发；一旦某个 job 中途失败，
 * 后续步骤全部跳过，那条告警永远发不出来 —— 站点就静默停更了。
 * workflow 里用 `if: failure()` 调这个脚本，保证失败也有声音。
 *
 * ALERT_STAGE / ALERT_SHARD 用来区分是哪个 job、哪个分片挂的。
 */
import { sendAlertText } from './lib/alert.mjs';

const stage = process.env.ALERT_STAGE || '未知阶段';
const shard = process.env.ALERT_SHARD;
const where = shard === undefined || shard === '' ? stage : `${stage}（分片 ${shard}）`;
const repo = process.env.GITHUB_REPOSITORY || 'UPkZ9bC2K8MEvghe/campus-jobs';
const runId = process.env.GITHUB_RUN_ID;
const runUrl = runId
  ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${runId}`
  : '（非 CI 环境，无运行链接）';

const text = [
  '【校招数据抓取告警】流水线失败',
  `阶段：${where}`,
  `运行：${runUrl}`,
  '数据没有更新，站点仍是上一次成功的内容；点上面的链接可以看到失败的具体步骤。',
].join('\n');

console.log(`推送失败告警：${where}`);
const ok = await sendAlertText(text);
console.log(ok ? '失败告警已送达' : '失败告警未送达（未配置 FETCH_ALERT_WEBHOOK 或推送失败）');
