/* 兜底：app.js 未加载或初始化失败时，点击「求职工具」直接打开工具页，避免点了没反应 */
(function () {
  document.addEventListener('click', function (e) {
    var tab = e.target && e.target.closest ? e.target.closest('[data-view="tools"]') : null;
    if (!tab || window.__cjToolsReady) return;
    e.preventDefault();
    e.stopPropagation();
    location.href = tab.getAttribute('href') || 'tools/career/';
  }, true);
})();
