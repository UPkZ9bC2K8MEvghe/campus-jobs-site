/* 抓取告警推送：按 webhook 域名自动选择消息格式
 *
 * 飞书 / 企微 / 钉钉的自定义机器人 body 结构并不一样，配错时只会拿到 HTTP 400 或
 * errcode 非 0；而调用点本来就在 catch-all 里，很容易「以为配好了、其实一直没发出去」。
 * 所以这里按域名分流，并且把业务返回码也校验一遍 —— HTTP 200 不代表消息真的送达。
 *
 * 三家机器人的安全设置都要选「自定义关键词」（关键词填「校招」，能命中标题
 * 「【校招数据抓取告警】」）。本实现不做加签：URL 里带 timestamp/sign 的加签模式发不出去；
 * IP 白名单同样不可用，GitHub runner 的出口 IP 不固定。
 */

/** 按 webhook 地址决定请求体：飞书 { msg_type, content:{ text } }，企微/钉钉 { msgtype, text:{ content } } */
export function buildAlertBody(url, text) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return { text }; // 非法地址交给 fetch 自己报错
  }
  // 飞书（含国际版 Lark）
  if (/(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(host)) {
    return { msg_type: 'text', content: { text } };
  }
  // 企业微信群机器人 / 钉钉自定义机器人
  if (host === 'qyapi.weixin.qq.com' || host === 'oapi.dingtalk.com') {
    return { msgtype: 'text', text: { content: text } };
  }
  // Slack Incoming Webhook 及其它通用地址
  return { text };
}

/** 业务返回码：飞书 code、企微/钉钉 errcode，0 视为成功；不返回该字段的服务按 HTTP 状态判断 */
function bizCode(payload) {
  const raw = payload?.errcode ?? payload?.code ?? payload?.StatusCode;
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  return Number.isNaN(n) ? null : n;
}

/**
 * 发送任意文本告警。未配置 FETCH_ALERT_WEBHOOK 时直接跳过，不影响主流程。
 * @param {string} text 消息正文（机器人关键词也必须出现在这里）
 * @returns {Promise<boolean>} 是否确认送达
 */
export async function sendAlertText(text) {
  const url = process.env.FETCH_ALERT_WEBHOOK;
  if (!url) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildAlertBody(url, text)),
      signal: AbortSignal.timeout(10000),
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      // 非 JSON 响应（如 Slack 返回纯文本 ok）按 HTTP 状态判断
    }
    const code = payload ? bizCode(payload) : null;
    if (res.ok && (code === null || code === 0)) {
      console.log('已推送 webhook 告警');
      return true;
    }
    console.log(`webhook 告警失败：HTTP ${res.status}${code === null ? '' : ` code=${code}`}`);
    return false;
  } catch (e) {
    console.log(`webhook 告警失败：${e.message}`);
    return false;
  }
}

/** 抓取告警的固定格式：异常源列表 + 本轮补充岗位数。merge-shards 用这个。 */
export async function sendAlert(warnings, total) {
  return sendAlertText(`【校招数据抓取告警】\n${warnings.join('\n')}\n本次补充岗位 ${total} 条`);
}
