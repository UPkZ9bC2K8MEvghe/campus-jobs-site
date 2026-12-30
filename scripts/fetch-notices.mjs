/* 公告型来源流水线：高校就业网等公告 → 归一化为岗位行（source: 'notice'）
 * 流程：列表页 → 招聘关键词过滤 → 新链接抓详情 → 规则归一化 + 可选 LLM 归一化
 *      → 写入 data/notices.json 并合并进 data/supplement.json
 * 用法：node scripts/fetch-notices.mjs [--dry-run] [--force]
 * 环境变量：
 *   LLM_API_KEY / LLM_BASE_URL / LLM_MODEL                  主提供方
 *   LLM_FALLBACK_API_KEY / _BASE_URL / _MODEL               备用 1（主提供方失败时自动切换）
 *   LLM_FALLBACK2_API_KEY / _BASE_URL / _MODEL              备用 2
 *   未配置任何 LLM_API_KEY 时仅用规则解析
 *   NOTICE_MAX_NEW  每轮最多处理的新公告数（默认 40）
 *   NOTICE_LLM_MAX  每轮最多调用 LLM 的条数（默认 30）
 */
import * as cheerio from 'cheerio';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const SOURCES_FILE = path.join(DATA_DIR, 'notice-sources.json');
const NOTICES_FILE = path.join(DATA_DIR, 'notices.json');
const STATE_FILE = path.join(DATA_DIR, 'notice-state.json');
const SUPPLEMENT_FILE = path.join(DATA_DIR, 'supplement.json');
const HEALTH_FILE = path.join(DATA_DIR, 'fetch-health.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const DRY_RUN = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');
const MAX_NEW_PER_RUN = Math.max(1, Number(process.env.NOTICE_MAX_NEW) || 40);
const MAX_LLM_PER_RUN = Math.max(0, Number(process.env.NOTICE_LLM_MAX) || 30);
const NOTICE_KEEP_DAYS = 75;
const DETAIL_TIMEOUT = 20000;
const CONCURRENCY = 4;

const OWNERSHIPS = ['央国企', '民企', '外企', '合资', '事业单位', '其他'];
const INDUSTRIES = [
  'IT/互联网/游戏', '电子/通信/半导体', '金融', '医疗/医药/生物', '能源/化工/环保', '制造业',
  '房地产/建筑', '交通/物流/仓储', '贸易/批发/零售', '消费品', '教育/培训/科研', '专业服务',
  '生活服务业', '农林牧渔', '文化/传媒/广告/体育', '政府/事业单位/社会组织', '其他',
];
const DEGREES = ['大专', '本科', '硕士', '博士'];
const BATCHES = ['秋招', '春招', '实习', '提前批', '补录'];

const INCLUDE_RE = /(校园招聘|校招|应届生|应届毕业生|管培生|管理培训生|实习生|实习招聘|补录|秋招|春招|提前批|20\d{2}\s*届[^。]{0,20}招聘)/;
const EXCLUDE_RE = /(选调|公务员|事业单位|教师|辅导员|高层次人才|博士后|医院|学校|学院|大学|教育局|中小学|选聘|文职|军队|部队|人才引进|公开招[聘用]|拟聘|公示|成绩|资格复审|医师|护士|规培|招生|特岗|三支一扶|西部计划|协会|基金会|学会)/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const shiftDate = (days) => {
  const d = new Date(Date.now() + days * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex');
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function toISODate(s) {
  const m = String(s || '').match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
  if (!m) return '';
  const y = Number(m[1]);
  if (y < 2000 || y > 2100) return '';
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

async function readJSON(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

async function fetchText(url, timeout = DETAIL_TIMEOUT, retries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
        signal: AbortSignal.timeout(timeout),
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      let html = buf.toString('utf8');
      const head = html.slice(0, 2000);
      if (!/charset\s*=\s*["']?utf-?8/i.test(head) && /charset\s*=\s*["']?(gb2312|gbk|gb18030)/i.test(head)) {
        try { html = new TextDecoder('gb18030').decode(buf); } catch { /* 回退 utf8 */ }
      }
      return html;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(800);
    }
  }
  throw lastErr;
}

/* ---------- 列表页解析 ---------- */

const absUrl = (href, base) => {
  try { return new URL(href, base).href; } catch { return ''; }
};

function parseList(src, html) {
  const $ = cheerio.load(html);
  const base = src.detailBase || src.listUrl;
  const items = [];
  if (src.type === 'thu_xxfb') {
    $('li.clearfix').each((_, el) => {
      const a = $(el).find('a[ahref]').first();
      const ahref = a.attr('ahref');
      if (!ahref) return;
      const date = toISODate($(el).find('span').first().text());
      const raw = a.text().replace(/\s+/g, ' ').trim();
      const parts = raw.split(/————|——/).map((s) => s.trim()).filter(Boolean);
      const title = parts[0] || raw;
      const unit = parts[1] || '';
      items.push({ url: absUrl(ahref, base), title, unit, date });
    });
  } else if (src.type === 'hust_cms') {
    $('.nytzlist li').each((_, el) => {
      const a = $(el).find('h4 a').first();
      const href = a.attr('href');
      if (!href) return;
      const url = absUrl(href, base);
      // 站内详情页（zpinfo1/xxxx.htm）；微信外链跳过
      if (!/\/zpinfo\d*\/\d+\.htm/.test(url)) return;
      const date = toISODate($(el).find('time').text());
      items.push({ url, title: a.text().replace(/\s+/g, ' ').trim(), unit: '', date });
    });
  }
  return items.filter((it) => it.url && it.title);
}

function pageUrl(src, page) {
  if (page <= 1) return src.listUrl;
  if (src.pagePattern) return src.pagePattern.replace('{page}', String(page));
  if (src.type === 'hust_cms') return src.listUrl.replace(/index\.htm$/, `index_${page}.htm`);
  return src.listUrl;
}

/* ---------- 详情页解析 ---------- */

const collapse = (s) => String(s || '').replace(/[\u00a0\s]+/g, ' ').trim();

function pickField(text, label, nextLabels) {
  const next = nextLabels.map(escapeRe).join('|');
  const m = text.match(new RegExp(`${escapeRe(label)}\\s*[:：]\\s*([\\s\\S]*?)\\s*(?=(?:${next})\\s*[:：]|$)`));
  return m ? collapse(m[1]) : '';
}

function cleanBody(raw) {
  let s = String(raw || '')
    .replace(/\r/g, '')
    .replace(/[\u00a0\u3000\t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  s = s.replace(/(MicrosoftInternetExplorer4|DocumentNotSpecified|MsoNormal|xmlns:[a-z0-9]+="[^"]*")/g, ' ');
  return s.replace(/ {2,}/g, ' ').trim();
}

const THU_LABELS = ['公司名称', '公司性质', '公司规模', '公司行业', '职位性质', '职位类别', '学历要求', '招聘人数', '工作地点', '职位标签', '职位描述'];

function parseThuDetail(html, item) {
  const $ = cheerio.load(html);
  $('script,style,noscript').remove();
  const text = collapse($('body').text());
  const nextOf = (label) => THU_LABELS.slice(THU_LABELS.indexOf(label) + 1);
  const company = pickField(text, '公司名称', nextOf('公司名称'));
  const nature = pickField(text, '公司性质', nextOf('公司性质'));
  const industry = pickField(text, '公司行业', nextOf('公司行业'));
  const degreeRaw = pickField(text, '学历要求', nextOf('学历要求'));
  const workPlace = pickField(text, '工作地点', nextOf('工作地点'));
  const head = /内容\s*([\s\S]{4,120}?)\s*更新时间[:：]/.exec(text);
  const title = (head && head[1].trim()) || item.title;
  const date = toISODate((/更新时间[:：]\s*([\d.年月日-]+)/.exec(text) || [])[1]) || item.date || '';
  const dlHtml = (/【截止时间[:：]?\s*([^】]+)】/.exec(html) || [])[1] || '';
  const dlText = (/截止时间[:：]\s*([\d年月日./-]+)/.exec(text) || [])[1] || '';
  let body = '';
  const di = text.indexOf('职位描述');
  if (di >= 0) body = text.slice(di + 4).trim();
  body = cleanBody(body.replace(/^[>—\-\s]+/, ''));
  return { title, date, company, nature, industry, degreeRaw, workPlace, deadlineRaw: dlHtml || dlText, body };
}

function parseHustDetail(html, item) {
  const $ = cheerio.load(html);
  $('script,style,noscript').remove();
  const title = collapse($('.nyrtit h4.tit').first().text()) || item.title;
  const date = toISODate($('.nyrtit .time').first().text()) || item.date || '';
  let el = $('.arc-con .txt').first();
  if (!el.length) el = $('.content .txt').first();
  let body = '';
  if (el.length) {
    const clone = el.clone();
    clone.find('style,script').remove();
    clone.find('p,div,li,tr,h1,h2,h3,h4,h5,h6,br').each((_, node) => {
      $(node).after('\n');
    });
    body = cleanBody(clone.text());
  }
  return { title, date, company: '', nature: '', industry: '', degreeRaw: '', workPlace: '', deadlineRaw: '', body };
}

function parseGenericDetail(html, item) {
  const $ = cheerio.load(html);
  $('script,style,noscript').remove();
  const title = collapse($('title').first().text()) || item.title;
  const body = cleanBody($('body').text());
  return { title, date: item.date || '', company: '', nature: '', industry: '', degreeRaw: '', workPlace: '', deadlineRaw: '', body };
}

function parseDetail(src, html, item) {
  if (src.type === 'thu_xxfb') return parseThuDetail(html, item);
  if (src.type === 'hust_cms') return parseHustDetail(html, item);
  return parseGenericDetail(html, item);
}

/* ---------- 规则归一化 ---------- */

const REGION_SHORT = { 新疆维吾尔自治区: '新疆', 广西壮族自治区: '广西', 宁夏回族自治区: '宁夏', 内蒙古自治区: '内蒙古', 西藏自治区: '西藏' };

function cityOf(raw) {
  let s = String(raw || '').replace(/\s+/g, '').replace(/[（(][^）)]*[）)]/g, '');
  if (!s) return '';
  s = s.replace(/^.{2,8}?(?:省|自治区)/, '');
  s = s.replace(/^(河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门)/, '');
  const m = s.match(/^([\u4e00-\u9fa5]{2,6}?)(?:市|(?=州|地区|盟))/);
  if (m) s = m[1];
  else {
    const m2 = s.match(/([\u4e00-\u9fa5]{2,6}?)(?:市|地区|盟)/);
    if (m2) s = m2[1];
  }
  s = s.replace(/市$/, '').replace(/省$/, '').replace(/自治区$/, '').trim();
  if (s.length > 2 && /[0-9一二三四五六七八九十]+$/.test(s)) s = s.replace(/[0-9一二三四五六七八九十]+$/, '');
  if (s.length > 6) return '';
  if (REGION_SHORT[s]) return REGION_SHORT[s];
  return s;
}

const PROVINCE_SET = new Set(['河北', '山西', '辽宁', '吉林', '黑龙江', '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南', '广东', '海南', '四川', '贵州', '云南', '陕西', '甘肃', '青海', '内蒙古', '广西', '西藏', '宁夏', '新疆', '香港', '澳门', '台湾', '全国']);
const CITY_BAD_RE = /(福利|五险|六险|薪|险|金|假|培训|培养|工程|开发|岗位|专业|要求|发展|布局|区域|全国|类别|方向|经验|以上|以下|待遇|提供|机会|系统|有限|公司|集团|中心|校区|分部|业务|职能|产研)/;
function validCity(c) {
  if (!c || c.length < 2 || c.length > 6) return false;
  if (!/^[\u4e00-\u9fa5]+$/.test(c)) return false;
  if (CITY_BAD_RE.test(c) || PROVINCE_SET.has(c)) return false;
  if (/(区|县|镇|村)$/.test(c)) return false;
  if (/^[0-9一二三四五六七八九十]+$/.test(c)) return false;
  return true;
}

const CITY_LIST = ['北京', '上海', '天津', '重庆', '广州', '深圳', '杭州', '南京', '苏州', '武汉', '成都', '西安', '长沙', '郑州', '合肥', '济南', '青岛', '厦门', '福州', '宁波', '无锡', '佛山', '东莞', '珠海', '中山', '惠州', '昆明', '贵阳', '南宁', '海口', '沈阳', '大连', '长春', '哈尔滨', '石家庄', '太原', '呼和浩特', '兰州', '西宁', '银川', '乌鲁木齐', '拉萨', '南昌', '温州', '嘉兴', '绍兴', '金华', '台州', '常州', '南通', '徐州', '扬州', '镇江', '泰州', '烟台', '潍坊', '威海', '泉州', '汕头', '湛江', '柳州', '桂林', '绵阳', '德阳', '株洲', '湘潭', '宜昌', '襄阳', '洛阳', '芜湖', '滁州', '保定', '唐山', '廊坊', '秦皇岛', '鞍山', '吉林', '大庆', '包头', '榆林', '遵义', '曲靖', '三亚', '济宁', '邹城', '忻州'];
const KNOWN_CITIES = new Set([...CITY_LIST, ...Object.values(REGION_SHORT)]);

function citiesOfRaw(raw) {
  const out = [];
  for (const part of String(raw || '').split(/[、,，\/;；]|以及/)) {
    const c = cityOf(part);
    if (!validCity(c) || out.includes(c)) continue;
    // 非白名单城市必须原文带“市”后缀，避免把“职业规划”等普通词当城市
    if (!KNOWN_CITIES.has(c) && !/市/.test(part)) continue;
    out.push(c);
  }
  return out.slice(0, 6);
}

function citiesFromText(text) {
  const m = text.match(/(?:工作地点|工作城市|工作地址|办公地点|工作区域)\s*[:：]?\s*([^\n。！!；;]{2,50})/);
  if (m) {
    const c = citiesOfRaw(m[1]);
    if (c.length) return c;
  }
  const out = [];
  for (const city of CITY_LIST) {
    if (text.includes(city) && !out.includes(city)) out.push(city);
    if (out.length >= 4) break;
  }
  return out;
}

const SOE_RE = /(中建|中铁|中交|中冶|中化|中电|中核|中船|中航|中车|中煤|中钢|中铝|中粮|中材|中远|中海|中石油|中石化|国网|国家电网|南方电网|中国移动|中国联通|中国电信|中国广电|中国邮政|工商银行|建设银行|农业银行|中国银行|交通银行|国家开发银行|进出口银行|农业发展银行|华润|招商局|保利|三峡|国家能源|华能|华电|大唐|国电投|国家电投|兵器|航天|航空工业|中国商飞|中国航发|中国一汽|东风|国药|中国医药|中国烟草|中广核|中国电子|中国电科|中国有研|有研|钢研|中国诚通|中国国新|中国物流|中国稀土|中国盐业|中国融通|中国安能|国家管网)/;

const INDUSTRY_RULES = [
  [/互联网|软件|信息技术|计算机|游戏|人工智能|大数据|云计算|网络科技|信息科技/, 'IT/互联网/游戏'],
  [/半导体|集成电路|芯片|电子|通信|光电|微电子/, '电子/通信/半导体'],
  [/银行|证券|保险|金融|基金|信托|期货|投资|资产管理/, '金融'],
  [/医药|医疗|生物|制药|健康|医学/, '医疗/医药/生物'],
  [/能源|电力|电网|石油|石化|化工|环保|新能源|材料|冶金|钢铁|矿业|煤炭|核工业/, '能源/化工/环保'],
  [/房地产|地产|建筑|建设|土木|工程设计|设计院|城市规划/, '房地产/建筑'],
  [/物流|运输|航空|铁路|航运|快递|仓储|港口/, '交通/物流/仓储'],
  [/贸易|批发|零售|商贸|电商|商业/, '贸易/批发/零售'],
  [/消费品|快消|食品|饮料|服饰|纺织|家居|化妆品/, '消费品'],
  [/教育|培训|科研|学校|大学|研究院|研究所/, '教育/培训/科研'],
  [/咨询|会计|审计|律师|法律|人力资源|事务所|专业服务/, '专业服务'],
  [/文化|传媒|广告|体育|影视|娱乐|新闻|出版/, '文化/传媒/广告/体育'],
  [/农业|林业|畜牧|渔业|农林/, '农林牧渔'],
  [/政府|事业单位|协会|学会|基金会|社会组织/, '政府/事业单位/社会组织'],
  [/制造|机械|汽车|装备|工业|电器|家电|船舶|航空|航天|军工|仪器|自动化|设备/, '制造业'],
];

function ownershipOf(nature, company, text) {
  const n = String(nature || '');
  if (/事业/.test(n)) return '事业单位';
  if (/合资/.test(n)) return '合资';
  if (/外资|外商|港澳台|国外/.test(n)) return '外企';
  if (/国有|央企|中央|国企|全民所有/.test(n)) return '央国企';
  if (/民营|私营|民企|个体/.test(n)) return '民企';
  if (SOE_RE.test(company)) return '央国企';
  if (/央企|中央企业|国有独资|国有控股/.test(text.slice(0, 800))) return '央国企';
  if (/外商独资|外资企业/.test(text.slice(0, 800))) return '外企';
  return '其他';
}

function industriesOf(industry, company) {
  const hay = `${industry || ''} ${company || ''}`;
  const out = [];
  for (const [re, name] of INDUSTRY_RULES) {
    if (re.test(hay) && !out.includes(name)) out.push(name);
    if (out.length >= 2) break;
  }
  return out.length ? out : ['其他'];
}

function degreeOf(degreeRaw, text) {
  let s = String(degreeRaw || '');
  if (!s) {
    const m = text.match(/(?:学历要求|学历)[:：]?\s*([^\n。；;]{2,40})/);
    if (m) s = m[1];
  }
  if (s) {
    if (/不限|无要求/.test(s) && !/大专|专科|本科|硕士|博士/.test(s)) return [...DEGREES];
    const out = [];
    if (/大专|专科/.test(s)) out.push('大专');
    if (/本科|学士/.test(s)) out.push('本科');
    if (/硕士|研究生/.test(s)) out.push('硕士');
    if (/博士/.test(s)) out.push('博士');
    if (out.length) return DEGREES.filter((d) => out.includes(d));
  }
  if (/本科及以上/.test(text)) return ['本科', '硕士', '博士'];
  if (/硕士及以上|硕士研究生及以上/.test(text)) return ['硕士', '博士'];
  if (/博士研究生|博士学位/.test(text) && !/本科|硕士/.test(text.slice(0, 300))) return ['博士'];
  return ['本科', '硕士'];
}

function gradYearsOf(text) {
  const years = new Set();
  for (const m of text.matchAll(/(20\d{2})\s*届/g)) years.add(Number(m[1]));
  if (!years.size) {
    for (const m of text.matchAll(/(20\d{2})\s*年(?:度|春季|秋季|秋|春)?[^。\n]{0,8}(?:校园招聘|校招|应届|毕业生)/g)) years.add(Number(m[1]));
  }
  const arr = [...years].filter((y) => y >= 2024 && y <= 2031).sort((a, b) => a - b);
  return arr.length ? arr.slice(0, 3) : [2027];
}

function batchesOf(text) {
  const out = [];
  if (/提前批/.test(text)) out.push('提前批');
  if (/春招|春季(?:校园)?招聘/.test(text)) out.push('春招');
  if (/秋招|秋季(?:校园)?招聘/.test(text)) out.push('秋招');
  if (/实习/.test(text)) out.push('实习');
  if (/补录/.test(text) && !out.length) out.push('补录');
  return out.length ? out : ['秋招'];
}

function positionsOf(text) {
  const out = [];
  const POS_BAD_RE = /(类别|涵盖|包括|培养|要求|福利|待遇|薪资|五险|六险|一金|经验|方向|如下|详见|以上|以下|专业|学历|本科|硕士|博士|大专|应届|全职|实习|可选|可选|赛道|序列|布局|全域|岗位|提供|机会|系统|机制|发展|成长|晋升|薪酬)/;
  const m = text.match(/(?:招聘岗位|岗位名称|招聘职位|招聘专业及岗位|岗位方向|职位名称)\s*[:：]?\s*([^\n。！!；;]{2,60})/);
  if (m) {
    const seg = m[1].trim();
    if (!/[:：]/.test(seg) && seg.length <= 50) {
      for (const p of seg.split(/[、,，\/|]/)) {
        const s = p.replace(/^\d+[.、)）]?\s*/, '').replace(/[。.：:]+$/, '').replace(/(?:—|--?|－)\s*(?:首年|月薪|年薪|薪资|综合).*$/, '').replace(/\d+\s*人$/, '').trim();
        if (s.length < 2 || s.length > 16) continue;
        if (POS_BAD_RE.test(s)) continue;
        if (/\s/.test(s) && s.split(/\s+/).length > 3) continue;
        if (!/[\u4e00-\u9fa5A-Za-z]/.test(s)) continue;
        if (!out.includes(s)) out.push(s);
        if (out.length >= 8) break;
      }
    }
  }
  return out;
}

function deadlineOf(deadlineRaw, text) {
  const fromField = toISODate(deadlineRaw);
  if (fromField) return fromField;
  const patterns = [
    /(?:截止|截至)(?:时间|日期|报名|投递)?[^。\n]{0,10}?(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/,
    /(?:投递|报名|简历投递|网申)[^。\n]{0,14}?(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?\s*(?:前|截止|止)/,
    /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:24[:：]00\s*)?(?:前|截止|止)/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const iso = `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    }
  }
  return '';
}

function cleanCompanyName(s) {
  return String(s || '')
    .replace(/^[【\[][^】\]]*[】\]]/, '')
    .replace(/(20\d{2}\s*(?:年|届)?|\d{2}\s*届|春季|秋季|春招|秋招|校园招聘|校招|招聘|补录|提前批|简章|公告|启事|启动|正式启动|专场|双选会|宣讲会)/g, ' ')
    .replace(/[｜|：:，,。.!！~～\-—\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function companyFromTitle(title) {
  const t = String(title || '').trim();
  const seg = t.includes('｜') || t.includes('|') ? t.split(/[｜|]/).pop().trim() : t;
  const m = seg.match(/^([\u4e00-\u9fa5A-Za-z0-9（）()·&\- /]{2,30}?)(?=20\d{2}\s*(?:届|年)|春季|秋季|春招|秋招|校园招聘|校招|招聘|补录|实习生|管培|提前批)/);
  let name = m ? cleanCompanyName(m[1]) : cleanCompanyName(seg).slice(0, 30);
  if (/[/／]/.test(name) && !/(公司|集团|银行|研究院|设计院|研究所|事务所|中心|厂)/.test(name)) {
    name = name.split(/[/／]/).pop().trim();
  }
  if (name.length > 30) name = name.slice(0, 30);
  return name || '未知单位';
}

function majorsOf(text) {
  const m = text.match(/(?:专业要求|需求专业|专业方向|专业)[:：]\s*([^\n。；;]{2,80})/);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim().slice(0, 80);
}

function externalApplyUrl(html, src, url) {
  const $ = cheerio.load(html);
  let siteHost = '';
  try { siteHost = new URL(url).host; } catch { /* ignore */ }
  const links = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (!/^https?:\/\//i.test(href)) return;
    try {
      const u = new URL(href);
      if (u.host === siteHost) return;
      if (/weixin\.qq\.com|mp\.weixin|baidu\.com|beian|miit|w3\.org|qq\.com|bing\.com|google\.com|so\.com/.test(u.host)) return;
      links.push({ url: href, text: collapse($(el).text()) });
    } catch { /* ignore */ }
  });
  const hit = links.find((l) => /(网申|投递|报名|申请|入口|链接|官网)/.test(l.text));
  if (hit && hit.url.length <= 300) return hit.url;
  if (src.applyUrlHint) {
    const m = links.find((l) => new RegExp(src.applyUrlHint).test(l.url));
    if (m) return m.url;
  }
  return '';
}

function bodyApplyUrl(body) {
  const m = String(body || '').match(/(?:网申|简历投递|投递|报名|申请)(?:链接|地址|入口|网址|通道)?\s*[:：]?\s*(https?:\/\/[^\s，。；;）)】>]+)/);
  if (m && m[1].length <= 300) return m[1];
  return '';
}

function buildNote(body, url) {
  let text = String(body || '').replace(/\n{2,}/g, '\n').trim();
  if (text.length > 1000) text = `${text.slice(0, 1000).trim()}…`;
  return `${text}\n\n原文链接：${url}`.trim();
}

function ruleFields(src, item, detail) {
  const title = detail.title || item.title;
  const body = detail.body || '';
  const text = `${title}\n${body}`;
  const company = cleanCompanyName(detail.company) || cleanCompanyName(item.unit) || companyFromTitle(title);
  const positions = positionsOf(text);
  const workCities = citiesOfRaw(detail.workPlace || '');
  const bodyForCities = `${detail.workPlace ? `工作地点：${detail.workPlace}\n` : ''}${body}`;
  const cities = workCities.length ? workCities : citiesFromText(bodyForCities);
  const applyUrl = bodyApplyUrl(body) || externalApplyUrl(detail.html || '', src, item.url);
  return {
    company,
    ownership: ownershipOf(detail.nature, company, text),
    industries: industriesOf(detail.industry, company),
    positions: positions.length ? positions : ['校园招聘'],
    cities,
    nationwide: /全国/.test(detail.workPlace || ''),
    gradYears: gradYearsOf(text),
    batches: batchesOf(title),
    degree: degreeOf(detail.degreeRaw, text),
    deadline: deadlineOf(detail.deadlineRaw, text),
    applyUrl: applyUrl || '',
    majors: majorsOf(text),
  };
}

function applyLlmFields(rule, out) {
  const r = { ...rule };
  if (!out || typeof out !== 'object') return r;
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  if (str(out.company)) r.company = str(out.company).slice(0, 60);
  if (OWNERSHIPS.includes(str(out.ownership))) r.ownership = str(out.ownership);
  const inds = Array.isArray(out.industries) ? out.industries.map(str).filter((i) => INDUSTRIES.includes(i)) : [];
  if (inds.length) r.industries = [...new Set(inds)].slice(0, 3);
  const pos = Array.isArray(out.positions) ? out.positions.map(str).filter((p) => p.length >= 1 && p.length <= 24) : [];
  if (pos.length) r.positions = [...new Set(pos)].slice(0, 10);
  const cities = Array.isArray(out.cities) ? out.cities.map(str).map(cityOf).filter((c) => c && c.length >= 2) : [];
  if (cities.length) r.cities = [...new Set(cities)].slice(0, 6);
  const deg = Array.isArray(out.degree) ? out.degree.map(str).filter((d) => DEGREES.includes(d)) : [];
  if (deg.length) r.degree = DEGREES.filter((d) => deg.includes(d));
  const gy = Array.isArray(out.gradYears) ? out.gradYears.map(Number).filter((n) => Number.isInteger(n) && n >= 2020 && n <= 2035) : [];
  if (gy.length) r.gradYears = [...new Set(gy)].sort((a, b) => a - b);
  const bt = Array.isArray(out.batches) ? out.batches.map(str).filter((b) => BATCHES.includes(b)) : [];
  if (bt.length) r.batches = [...new Set(bt)];
  const dl = str(out.deadline);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dl)) r.deadline = dl;
  const au = str(out.applyUrl);
  if (/^https?:\/\//i.test(au) && au.length <= 300) r.applyUrl = au;
  const mj = str(out.majors);
  if (mj) r.majors = mj.slice(0, 80);
  const sum = str(out.summary);
  if (sum) r.llmSummary = sum.slice(0, 200);
  return r;
}

/* ---------- LLM 归一化（OpenAI 兼容接口） ---------- */

function llmConfig() {
  const providers = [];
  for (const prefix of ['LLM', 'LLM_FALLBACK', 'LLM_FALLBACK2']) {
    const key = process.env[`${prefix}_API_KEY`] || '';
    if (!key) continue;
    providers.push({
      key,
      base: (process.env[`${prefix}_BASE_URL`] || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: process.env[`${prefix}_MODEL`] || 'gpt-4o-mini',
      fails: 0,
      disabled: false,
    });
  }
  return providers.length ? { providers } : null;
}

async function llmExtract(cfg, { title, siteName, date, body }) {
  const prompt = `你是校招信息结构化助手。根据公告标题和正文提取结构化字段，只输出一个 JSON 对象（不要 markdown 代码块或解释）。
字段：
- isCampusJob: 布尔，是否为面向应届毕业生的校园招聘公告（选调生/公务员/教师/辅导员/医院/事业单位公开招考/社招等非企业校招填 false）
- company: 招聘单位规范全称
- ownership: 以下之一：${OWNERSHIPS.join(' / ')}
- industries: 从以下选 1~2 个：${INDUSTRIES.join('、')}
- positions: 岗位名称数组（最多 10 个，来自公告原文，不要编造；若公告只写“校园招聘”则填 ["校园招聘"]）
- cities: 工作城市数组（去掉“市”，最多 6 个）
- degree: 从 大专/本科/硕士/博士 中选（如“本科及以上”填 ["本科","硕士","博士"]）
- gradYears: 毕业届次数字数组，如 [2027]
- batches: 从 秋招/春招/实习/提前批/补录 中选
- deadline: 投递截止日期，格式 YYYY-MM-DD，没有则 ""
- applyUrl: 网申/投递链接，没有则 ""
- majors: 专业要求（一句话，没有则 ""）
- summary: 公告要点一句话概述
标题：${title}
站点：${siteName}
发布日期：${date || ''}
正文：
${String(body || '').slice(0, 5000)}`;
  let lastErr = null;
  for (const p of cfg.providers) {
    if (p.disabled) continue;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${p.base}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
          body: JSON.stringify({
            model: p.model,
            temperature: 0,
            messages: [{ role: 'user', content: prompt }],
          }),
          signal: AbortSignal.timeout(60000),
        });
        if (!res.ok) {
          const retryable = res.status === 429 || res.status >= 500;
          const err = new Error(`HTTP ${res.status}（${p.model}）`);
          if (!retryable) { p.disabled = true; throw err; }
          lastErr = err;
          if (attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
          break;
        }
        const j = await res.json();
        const content = j.choices?.[0]?.message?.content || '';
        const m = content.match(/\{[\s\S]*\}/);
        if (!m) throw new Error(`返回内容无法解析为 JSON（${p.model}）`);
        const out = JSON.parse(m[0]);
        p.fails = 0;
        if (p !== cfg.providers[0]) console.log(`- LLM 已切换至备用提供方：${p.model}`);
        return out;
      } catch (e) {
        lastErr = e;
        if (p.disabled) break;
        if (attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }
      }
    }
    p.fails += 1;
    if (p.fails >= 2) p.disabled = true;
    console.log(`::warning::LLM 提供方失败（${p.model}）：${lastErr ? lastErr.message : '未知错误'}${p.disabled ? '，本轮停用并切换' : ''}`);
  }
  throw lastErr || new Error('没有可用的 LLM 提供方');
}

/* ---------- 主流程 ---------- */

function buildRow(src, item, detail, f) {
  const url = item.url;
  const id = `notice_${sha1(url).slice(0, 16)}`;
  const updatedAt = item.date || detail.date || todayStr();
  return {
    id,
    company: f.company,
    ownership: f.ownership,
    industries: f.industries,
    positions: f.positions,
    cities: f.cities,
    nationwide: !!f.nationwide,
    gradYears: f.gradYears,
    gradUnlimited: false,
    batches: f.batches,
    degree: f.degree,
    writtenTest: null,
    deadline: f.deadline || '',
    deadlineText: '',
    updatedAt,
    sm: `${f.positions.join(' ')} ${f.majors || ''}`.toLowerCase().trim(),
    source: 'notice',
    sourceName: src.name || src.key,
    sourceUrl: url,
    apply: { url: f.applyUrl || url },
    note: buildNote(detail.body || detail.summary || '', url),
    majors: f.majors || '',
  };
}

const noticeDedupeKey = (r) => [r.sourceName || '', r.company || '', [...(r.positions || [])].sort().join('|')].join('§');

function dedupeNotices(rows) {
  const map = new Map();
  for (const r of rows) {
    const k = noticeDedupeKey(r);
    const prev = map.get(k);
    if (!prev) { map.set(k, r); continue; }
    const cmp = String(r.updatedAt || '').localeCompare(String(prev.updatedAt || ''));
    if (cmp > 0 || (cmp === 0 && String(r.id) > String(prev.id))) map.set(k, r);
  }
  return [...map.values()];
}

const isFreshNotice = (r) => {
  const minUpdated = shiftDate(-NOTICE_KEEP_DAYS);
  if (r.updatedAt && r.updatedAt < minUpdated) return false;
  const minDeadline = shiftDate(-7);
  if (r.deadline && r.deadline < minDeadline) return false;
  return true;
};

async function runPool(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const llm = llmConfig();
  if (!llm) console.log('::warning::未配置 LLM_API_KEY，公告归一化仅使用规则解析');
  else console.log(`LLM 提供方：${llm.providers.map((p) => p.model).join(' → ')}`);

  const sources = await readJSON(SOURCES_FILE, []);
  if (!Array.isArray(sources) || !sources.length) {
    console.log('无公告来源配置，跳过');
    return;
  }
  const state = await readJSON(STATE_FILE, { seen: {}, failed: {} });
  state.seen ||= {};
  state.failed ||= {};
  const prevNotices = await readJSON(NOTICES_FILE, []);
  const noticesById = new Map((Array.isArray(prevNotices) ? prevNotices : []).map((r) => [r.id, r]));
  const today = todayStr();
  const ctx = {
    llm, state, noticesById, today,
    processed: 0, added: 0, skipped: 0, dup: 0, failed: 0, llmUsed: 0, llmErrors: 0,
  };

  for (const src of sources) {
    if (!src || !src.key || !src.listUrl || !src.type) continue;
    const items = [];
    const pages = Math.max(1, Number(src.pages) || 1);
    for (let p = 1; p <= pages; p++) {
      try {
        const html = await fetchText(pageUrl(src, p));
        items.push(...parseList(src, html));
      } catch (e) {
        console.log(`::warning::公告源 ${src.key} 第 ${p} 页列表抓取失败：${e.message}`);
        break;
      }
    }
    const include = src.include ? new RegExp(src.include) : INCLUDE_RE;
    const exclude = src.exclude ? new RegExp(src.exclude) : EXCLUDE_RE;
    const minDate = shiftDate(-NOTICE_KEEP_DAYS);
    const seenInList = new Set();
    const candidates = [];
    for (const it of items) {
      if (seenInList.has(it.url)) continue;
      seenInList.add(it.url);
      if (!include.test(it.title)) continue;
      if (exclude.test(it.title)) continue;
      if (it.date && it.date < minDate) continue;
      candidates.push(it);
    }
    candidates.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const fresh = candidates.filter((it) => (FORCE || !state.seen[it.url]) && !(state.failed[it.url] >= 2));
    console.log(`[${src.key}] 列表 ${items.length} 条，符合招聘公告 ${candidates.length} 条，待处理新公告 ${Math.min(fresh.length, Math.max(0, MAX_NEW_PER_RUN - ctx.processed))} 条`);
    const todo = fresh.slice(0, Math.max(0, MAX_NEW_PER_RUN - ctx.processed));
    await runPool(todo, CONCURRENCY, async (item) => {
      ctx.processed += 1;
      try {
        const html = await fetchText(item.url);
        const detail = parseDetail(src, html, item);
        detail.html = html;
        let fields = ruleFields(src, item, detail);
        let usedLlm = false;
        if (ctx.llm && ctx.llmUsed < MAX_LLM_PER_RUN) {
          ctx.llmUsed += 1;
          try {
            const out = await llmExtract(ctx.llm, { title: detail.title || item.title, siteName: src.name, date: item.date || detail.date, body: detail.body });
            if (out && out.isCampusJob === false) {
              ctx.state.seen[item.url] = { at: today, ok: true, skipped: 'not-campus' };
              ctx.skipped += 1;
              console.log(`- 跳过（非企业校招）：${detail.title || item.title}`);
              return;
            }
            fields = applyLlmFields(fields, out);
            usedLlm = true;
          } catch (e) {
            ctx.llmErrors += 1;
            console.log(`::warning::LLM 归一化失败（${item.url}）：${e.message}`);
          }
        }
        const row = buildRow(src, item, detail, fields);
        const dupKey = noticeDedupeKey(row);
        let replaced = null;
        for (const [id, r] of ctx.noticesById) {
          if (id !== row.id && noticeDedupeKey(r) === dupKey) { replaced = { id, r }; break; }
        }
        if (replaced && String(replaced.r.updatedAt || '') >= String(row.updatedAt || '')) {
          ctx.state.seen[item.url] = { at: today, ok: true, id: replaced.id, dup: true };
          delete ctx.state.failed[item.url];
          ctx.dup += 1;
          console.log(`- 重复公告跳过：${row.company}（已有 ${replaced.id}）`);
          return;
        }
        if (replaced) ctx.noticesById.delete(replaced.id);
        ctx.noticesById.set(row.id, row);
        ctx.state.seen[item.url] = { at: today, ok: true, id: row.id };
        delete ctx.state.failed[item.url];
        ctx.added += 1;
        console.log(`+ 新增公告：${row.company} | ${row.positions.slice(0, 3).join('/')} | ${row.cities.join('/') || '-'} | 截止 ${row.deadline || '未注明'} | ${usedLlm ? 'LLM' : '规则'}`);
      } catch (e) {
        ctx.failed += 1;
        const n = (ctx.state.failed[item.url] || 0) + 1;
        ctx.state.failed[item.url] = n;
        if (n >= 2) ctx.state.seen[item.url] = { at: today, ok: false, error: String(e.message).slice(0, 120) };
        console.log(`::warning::公告处理失败（${item.url}）：${e.message}`);
      }
    });
  }

  // 清理过期公告与状态
  const keptNotices = dedupeNotices([...noticesById.values()].filter(isFreshNotice))
    .sort((a, b) => a.id.localeCompare(b.id));
  const minSeen = shiftDate(-120);
  const seenEntries = Object.entries(state.seen).filter(([, v]) => !v.at || v.at >= minSeen).slice(-5000);
  const nextState = {
    updatedAt: new Date().toISOString(),
    seen: Object.fromEntries(seenEntries),
    failed: Object.fromEntries(Object.entries(state.failed).filter(([url]) => !state.seen[url]).slice(-2000)),
  };

  console.log(`公告流水线完成：处理 ${ctx.processed} 条，新增 ${ctx.added} 条，非校招跳过 ${ctx.skipped} 条，重复跳过 ${ctx.dup} 条，失败 ${ctx.failed} 条；公告库共 ${keptNotices.length} 条${ctx.llmUsed ? `（LLM ${ctx.llmUsed} 次，失败 ${ctx.llmErrors} 次）` : '（规则解析）'}`);
  if (DRY_RUN) {
    console.log('dry-run 模式：未写入任何文件');
    return;
  }

  await writeFile(NOTICES_FILE, JSON.stringify(keptNotices), 'utf8');
  await writeFile(STATE_FILE, JSON.stringify(nextState, null, 2) + '\n', 'utf8');

  const supplement = await readJSON(SUPPLEMENT_FILE, null);
  if (!Array.isArray(supplement)) {
    console.log('::warning::supplement.json 缺失或损坏，未合并公告行');
    return;
  }
  const others = supplement.filter((r) => r && r.source !== 'notice');
  const merged = [...others, ...keptNotices];
  await writeFile(SUPPLEMENT_FILE, JSON.stringify(merged), 'utf8');
  console.log(`supplement.json 已更新：${others.length} + 公告 ${keptNotices.length} = ${merged.length} 条`);

  // fetch-health.total 与 supplement 行数保持一致（validate-data 会校验）
  try {
    const health = JSON.parse(await readFile(HEALTH_FILE, 'utf8'));
    if (health && typeof health === 'object') {
      health.total = merged.length;
      await writeFile(HEALTH_FILE, JSON.stringify(health, null, 2), 'utf8');
    }
  } catch { /* 健康报告缺失时跳过 */ }
}

main().catch((e) => {
  console.error(`公告流水线异常：${e.message}`);
  process.exitCode = 1;
});
