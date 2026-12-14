const test = require('node:test');
const assert = require('node:assert');
const { toUsdM } = require('../import');

test('金额换算：美元不被当人民币（「美元」里含「元」）', () => {
  assert.equal(toUsdM('最高12亿美元'), 1200);
  assert.equal(toUsdM('5000万美元'), 50);
  assert.equal(toUsdM('1.5亿美金'), 150);
});

test('金额换算：人民币按 7.2 折美元', () => {
  assert.equal(toUsdM('3亿元人民币'), 41.7);
  assert.equal(toUsdM('最高5亿人民币'), 69.4);
  assert.equal(toUsdM('2,000万元人民币'), 2.8);
});

test('金额换算：认不出的返回 null（宁可空，不可编）', () => {
  assert.equal(toUsdM('未披露'), null);
  assert.equal(toUsdM(''), null);
  assert.equal(toUsdM(undefined), null);
});

test('金额换算：复合金额（首付+里程碑+合计）不取第一个，返回 null', () => {
  // 荣昌 RC148 真实踩坑：原文含 6.5/49.5/56 三个金额，旧代码取 6.5 亿=650（应为约 5600）
  assert.equal(toUsdM('首付款6.5亿美元＋最高49.5亿美元开发、监管及商业化里程碑付款（合计约56亿美元）'), null);
  assert.equal(toUsdM('累计已收13亿美元，后续最高71亿美元'), null);
  assert.equal(toUsdM('12亿美元（约合86亿元人民币）'), null);   // 同一金额两种币种也算多个，宁空
});
