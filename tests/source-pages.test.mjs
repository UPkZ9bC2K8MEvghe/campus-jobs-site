import test from 'node:test';
import assert from 'node:assert/strict';
import { beijingDate, pageFileName, selectJobPages, diffSnapshotRows, SAFE_ID_RE, addDays, sanitizeHtml, stripTags } from '../scripts/lib/source-pages.mjs';

test('北京时间日期：UTC 16:00 之后算次日', () => {
  assert.equal(beijingDate(new Date('2026-12-29T15:59:00Z')), '2026-12-29');
  assert.equal(beijingDate(new Date('2026-12-29T16:00:00Z')), '2026-12-30');
});

test('岗位文件名规则与企业页 slug 一致', () => {
  assert.equal(pageFileName('华为技术有限公司'), '华为技术有限公司');
  assert.equal(pageFileName('A/B:C*D?'), 'A-B-C-D-');
  assert.equal(pageFileName(' 甲乙  丙 '), '甲乙 丙');
});

test('岗位页筛选：剔除已截止 / 脏企业名 / 非法 id', () => {
  const rows = [
    { id: 'a1', company: '甲公司', deadline: null, updatedAt: '2026-12-01' },
    { id: 'a2', company: '乙公司', deadline: '2026-01-01', updatedAt: '2026-12-02' },
    { id: 'a3', company: '使用说明', deadline: null, updatedAt: '2026-12-03' },
    { id: 'bad/id', company: '丙公司', deadline: null, updatedAt: '2026-12-04' },
    { id: 'a5', company: '丁公司', deadline: '2026-12-31', updatedAt: '2026-12-05' },
  ];
  const { selected, openCount } = selectJobPages(rows, { today: '2026-12-29', budget: 10 });
  assert.equal(openCount, 2);
  assert.deepEqual(selected.map((r) => r.id), ['a5', 'a1']);
});

test('岗位页名额：按更新时间倒序截断，budget 为 0 时不生成', () => {
  const rows = [
    { id: 'x1', company: '甲', deadline: null, updatedAt: '2026-12-01' },
    { id: 'x2', company: '乙', deadline: null, updatedAt: '2026-12-09' },
    { id: 'x3', company: '丙', deadline: null, updatedAt: '2026-12-05' },
  ];
  const { selected, openCount } = selectJobPages(rows, { today: '2026-12-29', budget: 2 });
  assert.equal(openCount, 3);
  assert.deepEqual(selected.map((r) => r.id), ['x2', 'x3']);
  assert.equal(selectJobPages(rows, { today: '2026-12-29', budget: 0 }).selected.length, 0);
});

test('快照对比：按 id 集合做差', () => {
  const prev = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const curr = [{ id: 'b' }, { id: 'c' }, { id: 'd' }];
  const { added, removed } = diffSnapshotRows(prev, curr);
  assert.deepEqual(added.map((r) => r.id), ['d']);
  assert.deepEqual(removed.map((r) => r.id), ['a']);
});

test('合法 id 字符集与真实数据形态一致', () => {
  for (const id of ['recvtLYdzvjfl1', 'off_beisen-casia_z0', 'pub_81948430']) assert.equal(SAFE_ID_RE.test(id), true);
  for (const id of ['a/b', 'a b', '', '中文']) assert.equal(SAFE_ID_RE.test(id), false);
});

test('addDays：跨月跨年按 UTC 正午计算', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2026-12-31', 0), '2026-12-31');
});

test('sanitizeHtml：只留排版标签与闭合，去掉属性、脚本与图片', () => {
  assert.equal(sanitizeHtml('<p class="x">a</p><script>alert(1)</script><ul><li onclick="e()">b</li></ul>'), '<p>a</p><ul><li>b</li></ul>');
  assert.equal(sanitizeHtml('<img src=x onerror=alert(1)><a href="javascript:1">链</a>'), '链');
  assert.equal(sanitizeHtml('<h2>t</h2><strong>粗</strong><br/>'), 't<strong>粗</strong><br>');
});

test('stripTags：富文本转纯文本并压缩空白', () => {
  assert.equal(stripTags('<p>a&nbsp;<b>b</b></p>\n<p>c</p>'), 'a&nbsp; b c');
  assert.equal(stripTags(''), '');
});
