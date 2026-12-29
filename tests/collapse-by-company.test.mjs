import test from 'node:test';
import assert from 'node:assert/strict';
import {
  companyKey, pushUnique, withPosLabel, collapseByCompany,
} from '../scripts/lib/collapse-by-company.mjs';

test('companyKey：去空白 + 转小写', () => {
  assert.equal(companyKey(' 字节 跳动 '), '字节跳动');
  assert.equal(companyKey('ABC Corp'), 'abccorp');
  assert.equal(companyKey(undefined), '');
});

test('pushUnique：去重并保持原有顺序，忽略空值', () => {
  const target = ['a'];
  pushUnique(target, ['b', 'a', null, '', 'b', 'c']);
  assert.deepEqual(target, ['a', 'b', 'c']);
});

test('withPosLabel：补岗位名前缀且幂等', () => {
  assert.equal(withPosLabel('', ['前端']), '');
  assert.equal(withPosLabel('负责页面开发与性能优化。', ['前端']), '【前端】\n负责页面开发与性能优化。');
  const once = withPosLabel('负责页面开发与性能优化。', ['前端']);
  assert.equal(withPosLabel(once, ['前端']), once);
  assert.equal(withPosLabel('【前端】\n负责页面开发与性能优化。', ['前端', '后端']), '【前端】\n负责页面开发与性能优化。');
});

test('collapseByCompany：同公司多行合并为一条', () => {
  const rows = [
    {
      id: 'a', company: ' 甲公司', positions: ['前端'], cities: ['北京'], industries: ['IT'],
      batches: ['秋招'], degree: ['本科'], gradYears: [2027], deadline: '2099-06-01', deadlineText: '6月1日',
      updatedAt: '2026-12-01', sm: 'k1', note: '', majors: '',
    },
    {
      id: 'b', company: '甲公司', positions: ['后端'], cities: ['上海'], industries: ['IT'],
      batches: ['秋招'], degree: ['硕士'], gradYears: [2027], deadline: '2099-01-01', deadlineText: '1月1日',
      updatedAt: '2026-12-02', sm: 'k2', note: '负责后端开发工作，要求熟悉 Java 与分布式系统。', majors: '计算机',
    },
  ];
  const details = { b: { apply: { url: 'https://apply.example.com' }, announce: '公告正文' } };
  const { rows: merged, details: mergedDetails, mergedGroups } = collapseByCompany(rows, details);
  assert.equal(mergedGroups, 1);
  assert.equal(merged.length, 1);
  const m = merged[0];
  assert.equal(m.id, 'b');
  assert.equal(m.company, '甲公司');
  assert.deepEqual(m.positions, ['前端', '后端']);
  assert.deepEqual(m.cities, ['北京', '上海']);
  assert.deepEqual(m.degree, ['本科', '硕士']);
  assert.deepEqual(m.gradYears, [2027]);
  assert.equal(m.deadline, '2099-01-01');
  assert.equal(m.sm, 'k1 k2');
  assert.equal(m.majors, '计算机');
  assert.match(m.note, /【后端】/);
  assert.deepEqual(mergedDetails.b.apply, { url: 'https://apply.example.com' });
  assert.equal(mergedDetails.b.announce, '公告正文');
});

test('collapseByCompany：无重复时原样返回且不合并', () => {
  const rows = [
    { id: 'a', company: '甲公司', positions: ['前端'], cities: ['北京'], deadline: '2099-01-01' },
    { id: 'b', company: '乙公司', positions: ['后端'], cities: ['上海'], deadline: '2099-01-01' },
  ];
  const res = collapseByCompany(rows, {});
  assert.equal(res.mergedGroups, 0);
  assert.equal(res.rows, rows);
});
