import test from 'node:test';
import assert from 'node:assert/strict';
import { isJunkCompanyName, isExpiredRow, countOpenCompanies } from '../scripts/lib/company-filter.mjs';

test('脏企业名识别', () => {
  assert.equal(isJunkCompanyName('华为技术有限公司'), false);
  assert.equal(isJunkCompanyName(''), false);
  assert.equal(isJunkCompanyName('点击查看 [表格](https://example.com)'), true);
  assert.equal(isJunkCompanyName('www.example.com'), true);
  assert.equal(isJunkCompanyName('使用说明'), true);
  assert.equal(isJunkCompanyName('表格说明'), true);
});

test('截止判定：严格早于今天才算过期，无 deadline 视为长期有效', () => {
  assert.equal(isExpiredRow({ deadline: '2026-12-28' }, '2026-12-29'), true);
  assert.equal(isExpiredRow({ deadline: '2026-12-29' }, '2026-12-29'), false);
  assert.equal(isExpiredRow({ deadline: '2026-12-30' }, '2026-12-29'), false);
  assert.equal(isExpiredRow({ deadline: null }, '2026-12-29'), false);
});

test('在招企业计数：去重、去脏名、去已截止', () => {
  const rows = [
    { company: '甲公司', deadline: null },
    { company: ' 甲公司 ', deadline: '2099-01-01' },
    { company: '乙公司', deadline: '2000-01-01' },
    { company: '丙公司', deadline: '2099-12-31' },
    { company: '', deadline: null },
    { company: '使用说明', deadline: null },
  ];
  assert.equal(countOpenCompanies(rows, '2026-12-29'), 2);
});
