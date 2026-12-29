import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeRows, SUPPORTED_VERSIONS } from '../scripts/lib/rows-codec.mjs';

test('支持的版本白名单为 v2 / v3', () => {
  assert.deepEqual(SUPPORTED_VERSIONS, [2, 3]);
});

test('兼容无版本号的旧数组格式', () => {
  const arr = [{ id: 'x', company: '某公司' }];
  assert.equal(decodeRows(arr), arr);
});

test('v2 行解码：字段、字典、可选列', () => {
  const row = [
    'id1', '甲公司', 0, [0], ['前端', '后端'], [0, 1], false, [2027], false, [0], [0], 1,
    '2026-12-31', '2026年12月31日截止', '2026-12-20', 'sm token',
    'official', '官网', 'https://hr.example.com', 'https://apply.example.com', '备注内容', '计算机类',
  ];
  const payload = {
    v: 2,
    d: { o: ['民企'], i: ['IT/互联网/游戏'], c: ['北京', '上海'], b: ['秋招'], g: ['本科'] },
    r: [row],
  };
  const [r] = decodeRows(payload);
  assert.equal(r.id, 'id1');
  assert.equal(r.company, '甲公司');
  assert.equal(r.ownership, '民企');
  assert.deepEqual(r.industries, ['IT/互联网/游戏']);
  assert.deepEqual(r.positions, ['前端', '后端']);
  assert.deepEqual(r.cities, ['北京', '上海']);
  assert.equal(r.nationwide, false);
  assert.deepEqual(r.gradYears, [2027]);
  assert.equal(r.gradUnlimited, false);
  assert.deepEqual(r.batches, ['秋招']);
  assert.deepEqual(r.degree, ['本科']);
  assert.equal(r.writtenTest, true);
  assert.equal(r.deadline, '2026-12-31');
  assert.equal(r.deadlineText, '2026年12月31日截止');
  assert.equal(r.updatedAt, '2026-12-20');
  assert.equal(r.sm, 'sm token');
  assert.equal(r.source, 'official');
  assert.equal(r.sourceName, '官网');
  assert.equal(r.sourceUrl, 'https://hr.example.com');
  assert.deepEqual(r.apply, { url: 'https://apply.example.com' });
  assert.equal(r.note, '备注内容');
  assert.equal(r.majors, '计算机类');
  assert.equal(r.positionCount, undefined);
});

test('v3 行解码：读 positionCount、忽略 sm 列、缺字典项返回空串', () => {
  const row = [
    'id2', '乙公司', 9, undefined, ['算法'], [0], true, [2026, 2027], true, [0], undefined, 0,
    undefined, '', '', 'stale sm',
  ];
  row[22] = 3;
  const payload = { v: 3, d: { o: ['民企'], c: ['深圳'] }, r: [row] };
  const [r] = decodeRows(payload);
  assert.equal(r.sm, '');
  assert.equal(r.positionCount, 3);
  assert.equal(r.ownership, '');
  assert.deepEqual(r.industries, []);
  assert.equal(r.nationwide, true);
  assert.equal(r.gradUnlimited, true);
  assert.equal(r.writtenTest, false);
  assert.equal(r.deadline, null);
  assert.deepEqual(r.cities, ['深圳']);
});

test('不支持的版本或非法载荷返回空数组，不静默解错', () => {
  assert.deepEqual(decodeRows({ v: 4, d: {}, r: [['x']] }), []);
  assert.deepEqual(decodeRows(null), []);
  assert.deepEqual(decodeRows({ v: 2 }), []);
});
