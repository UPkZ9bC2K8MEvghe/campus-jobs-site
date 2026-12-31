/**
 * 静态信源层各页面共用的 HTML 外壳（岗位页 / 每日页 / 聚合页）。
 * build-source-pages.mjs 与 build-source-hubs.mjs 都用这一份，避免样式与 meta 两处走样。
 */

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const STYLE = `:root{color-scheme:light}
body{margin:0;background:#f6f7f9;color:#1f2733;font:15px/1.75 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:24px 18px 64px}
a{color:#3b5bdb}
.crumb{font-size:13px;color:#6b7280;margin-bottom:14px}
h1{font-size:24px;margin:0 0 6px;line-height:1.4}
h2.qa{font-size:18px;margin:22px 0 8px;line-height:1.5}
.meta{color:#6b7280;font-size:13px;margin-bottom:18px}
.card{background:#fff;border:1px solid #e5e8ef;border-radius:12px;padding:18px 20px;margin-bottom:16px}
.card h2{font-size:16px;margin:0 0 10px}
dl{display:grid;grid-template-columns:84px 1fr;gap:6px 12px;margin:0;font-size:14px}
dt{color:#6b7280}
dd{margin:0}
ul{margin:0;padding-left:20px}
li{margin:2px 0}
.rel{font-size:14px}
.rel a{margin-right:12px;white-space:nowrap}
.note{font-size:12px;color:#8b93a1;margin-top:20px}
.note-body{white-space:pre-wrap;margin:0;font-size:14px}
.answer p{margin:6px 0}
.answer ul{margin:6px 0}
.btn{display:inline-block;margin:12px 10px 0 0;padding:8px 14px;border-radius:8px;background:#3b5bdb;color:#fff;text-decoration:none;font-size:14px}
.btn.ghost{background:#fff;color:#3b5bdb;border:1px solid #c7d2f5}
.pager{display:flex;justify-content:space-between;align-items:center;font-size:14px;margin:20px 0}
.tbl-wrap{overflow-x:auto}
.tbl{width:100%;border-collapse:collapse;font-size:13px}
.tbl th,.tbl td{text-align:left;padding:6px 8px;border-bottom:1px solid #eef0f4;vertical-align:top}
.tbl th{color:#6b7280;font-weight:600;white-space:nowrap}`;

export function pageShell({ title, desc, body, ld, canonical, site, today }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
<meta name="robots" content="index,follow,max-snippet:-1,max-image-preview:large">
<meta name="theme-color" content="#2b59ff">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="alternate" type="application/rss+xml" title="校招信息查询 · 每日新增岗位" href="/feeds.xml">
<meta property="og:type" content="website">
<meta property="og:site_name" content="校招信息查询">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:locale" content="zh_CN">
<meta property="og:image" content="${site}/icon-512.png">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${site}/icon-512.png">
<style>${STYLE}</style>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
</head>
<body><div class="wrap">${body}
<p class="note">信息整理自企业官方招聘公告，投递前请以企业官方最新公告为准。本页由构建脚本自动生成，数据更新于 ${today}。</p>
</div>
</body></html>`;
}
