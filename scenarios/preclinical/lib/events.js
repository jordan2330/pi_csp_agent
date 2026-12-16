'use strict';
/** 事件账本：events-<年>.json（唯一事实源；企微表只是它的投影） */

const fs = require('fs');
const path = require('path');

const WS = path.resolve(__dirname, '..', '..', '..');
const DIR = path.join(WS, 'output', 'history', 'preclinical');

const fileOf = (y) => path.join(DIR, `events-${y}.json`);

// 事件类型唯一词表（采集链 extract / 补录 import / 表投影 sheet 共用，避免键不同源导致 findSame 合并不上）
const TYPES = ['license_out', 'license_in', 'financing', 'milestone', 'partnership', 'other'];
const TYPE_ALIAS = { cooperation: 'partnership', bd: 'license_out' };
const typeOf = (t) => TYPES.includes(t) ? t : (TYPE_ALIAS[t] || 'other');

const load = (y) => {
  try { return JSON.parse(fs.readFileSync(fileOf(y), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return { events: {} };
    throw new Error(`events-${y}.json 读取失败（${e.message}）——拒绝以空账本继续，否则下次写盘会覆盖掉全部历史`);
  }
};
const save = (y, db) => {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = fileOf(y) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, fileOf(y));      // rename 原子：进程被杀只会剩 .tmp，账本本体不会半截
};

const dayNum = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 864e5);
// 资产代号集合：OLN324 / IBI324 / HSK47388 / RC298（不同稿子常给不同代号，如「IBI324（OLN324）」）
const codesOf = (s) => new Set((String(s || '').toUpperCase().match(/[A-Z]{2,6}-?\d{2,6}[A-Z0-9]{0,4}/g) || []));
const { same: sameAsset } = require('./aliases');
const shareCode = (a, b) => { const x = codesOf(a), y = codesOf(b); return [...x].some(c => [...y].some(d => sameAsset(c, d))); };
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

/** 同公司（或同资产）+ 同类型 + ±3 天 → 视为同一笔（转载/次日跟进稿自然折叠） */
function findSame(events, ev, days = 3) {
  const d0 = dayNum(ev.date);
  if (!Number.isFinite(d0)) return undefined;              // 无有效日期一律不合并
  return Object.entries(events).find(([, x]) => {
    if (x.type !== ev.type) return false;
    const d1 = dayNum(x.date);
    if (!Number.isFinite(d1) || Math.abs(d1 - d0) > days) return false;
    // 宁可多两行不可错并：只要任一侧没抽到资产，就不做合并（同公司一周两笔不同交易会被错并）
    if (!ev.asset_raw || !x.asset_raw) return false;
    return norm(x.asset_raw) === norm(ev.asset_raw) || shareCode(x.asset_raw, ev.asset_raw);
  });
}

function upsert(db, ev) {
  const hit = findSame(db.events, ev);
  if (!hit) {
    const key = `EVT|${ev.company_raw}|${ev.asset_raw || '-'}|${ev.type}|${ev.date}`;
    const isNew = !db.events[key];   // 无资产代号的事件 findSame 不合并，同键重跑是刷新而非新增（B 通知不能误报）
    db.events[key] = { ...ev, key, added_at: db.events[key]?.added_at || new Date().toISOString() };
    return { action: isNew ? 'added' : 'refreshed', key };
  }
  const [key, old] = hit;
  for (const f of ['asset_raw', 'phase_raw', 'amount_upfront_raw', 'amount_total_raw', 'territory_raw']) {
    if (!old[f] && ev[f]) old[f] = ev[f];
  }
  old.sources = [...(old.sources || []), ...(ev.sources || [])];
  old.updated_at = new Date().toISOString();
  return { action: 'merged', key };
}

module.exports = { DIR, fileOf, load, save, upsert, findSame, dayNum, codesOf, shareCode, TYPES, typeOf };