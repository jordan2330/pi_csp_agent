const test = require('node:test');
const assert = require('node:assert');
const events = require('../lib/events');

test('upsert：无资产代号的事件同键重跑是 refreshed 而非 added（B 通知不误报）', () => {
  const db = { events: {} };
  const e = { company_raw: 'X', asset_raw: '', type: 'financing', date: '2026-12-16' };
  const a = events.upsert(db, e);
  const b = events.upsert(db, { ...e });
  assert.equal(a.action, 'added');
  assert.equal(b.action, 'refreshed');
  assert.equal(Object.keys(db.events).length, 1);   // 不产生重复行
});

test('upsert：有资产代号 ±3 天同资产合并为 merged', () => {
  const db = { events: {} };
  events.upsert(db, { company_raw: 'X', asset_raw: 'AB-123', type: 'license_out', date: '2026-12-16' });
  const b = events.upsert(db, { company_raw: 'X', asset_raw: 'AB-123', type: 'license_out', date: '2026-12-17' });
  assert.equal(b.action, 'merged');
  assert.equal(Object.keys(db.events).length, 1);
});

test('typeOf：cooperation/bd 归一到采集链词表，合法值保留，未知落 other', () => {
  assert.equal(events.typeOf('cooperation'), 'partnership');
  assert.equal(events.typeOf('bd'), 'license_out');
  assert.equal(events.typeOf('partnership'), 'partnership');
  assert.equal(events.typeOf('license_out'), 'license_out');
  assert.equal(events.typeOf('未知'), 'other');
  assert.equal(events.typeOf(undefined), 'other');
});