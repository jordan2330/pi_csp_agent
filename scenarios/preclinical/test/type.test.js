// 类型词表对齐回归：调研侧写 cooperation/bd 时必须归一到采集链词表，否则事件键不同源、findSame 合并不上
const test = require('node:test');
const assert = require('node:assert');
const { typeOf } = require('../import');

test('类型归一：调研侧口语别名 → 采集链词表', () => {
  assert.equal(typeOf('cooperation'), 'partnership');
  assert.equal(typeOf('bd'), 'license_out');
  assert.equal(typeOf('partnership'), 'partnership');
  assert.equal(typeOf('license_out'), 'license_out');
});

test('类型归一：未知值落到 other，不抛错', () => {
  assert.equal(typeOf('随便写的'), 'other');
  assert.equal(typeOf(undefined), 'other');
});
