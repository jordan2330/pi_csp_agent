#!/usr/bin/env node
/**
 * 临床前管线信号 —— 每日抓取 + 抽取 + 入账本（Phase 0 用 --report 出人工复核表）
 *
 * 用法：
 *   node scenarios/preclinical/run.js --limit 50 --dry --report output/preclinical/review.md   # Phase 0：只看不写
 *   node scenarios/preclinical/run.js --no-llm                # 只跑抓取+关键词过滤（不需要 Key，验证源）
 *   node scenarios/preclinical/run.js --since-hours 30         # 日常：只看最近 30 小时
 *
 * 失败降级：单个源挂 → 跳过并告警；LLM 失败 → 该条进 needs_review，绝不静默丢弃。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config.json');
const { fetchWechat, fetchWechatQuery, fetchGoogleNews } = require('./lib/rss');
const { fetchCninfo } = require('./lib/cninfo');
const { pdfText } = require('./lib/pdf');
const { candidates } = require('./lib/filter');
const { extractOne } = require('./lib/extract');
const events = require('./lib/events');
const aliases = require('./lib/aliases');

const WS = path.resolve(__dirname, '..', '..');
require(path.join(WS, 'scripts', 'lib', 'wecom.js')).loadEnv();   // 复用零依赖 .env 解析（DASHSCOPE_API_KEY）
const arg = (n, d) => { const i = process.argv.indexOf(n); return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : d; };
const has = (f) => process.argv.includes(f);
const LIMIT = arg('--limit', 50);
const SINCE_H = arg('--since-hours', 24 * 7);
const MIN_SCORE = arg('--min-score', 4);
const DRY = has('--dry');
const NO_LLM = has('--no-llm');
const REPORT = (() => { const i = process.argv.indexOf('--report'); return i !== -1 ? process.argv[i + 1] : null; })();
const ONLY = (() => { const i = process.argv.indexOf('--source'); return i !== -1 ? process.argv[i + 1] : null; })();
const log = (...a) => console.log(...a);

(async () => {
  log(`═══ 抓取（${Object.keys(cfg.feeds).length} 个公众号 + ${cfg.google_news.length} 组 Google News + ${(cfg.cninfo_queries || []).length} 组 cninfo） ═══`);
  // 有 token 走 /api/query（按时间查任意区间，突破 RSS 20 条上限）；无 token 退回 RSS feed
  const sinceMs = Date.now() - SINCE_H * 3600e3;
  const after = new Date(sinceMs + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');   // 北京时间 YYYYMMDD
  const wechat = process.env.WECHAT2RSS_TOKEN
    ? await fetchWechatQuery(cfg, { after, log }).catch(e => { log(`  ⚠️ query 失败（${e.message}），退回 RSS feed`); return fetchWechat(cfg, log); })
    : await fetchWechat(cfg, log);
  const items = [
    ...wechat,
    ...await fetchCninfo(cfg, { hours: SINCE_H, log }),
    ...await fetchGoogleNews(cfg, log)
  ];
  const since = sinceMs;
  const fresh = items.filter(it => !it.published || Date.parse(it.published) >= since);
  log(`\n共 ${items.length} 条，${SINCE_H}h 内 ${fresh.length} 条`);

  const pool = ONLY ? fresh.filter(it => it.source.includes(ONLY)) : fresh;
  const cands = candidates(pool, cfg.keywords, { minScore: MIN_SCORE }).slice(0, LIMIT);
  log(`关键词过闸 ${cands.length} 条（阈值 ${MIN_SCORE}，上限 ${LIMIT}）`);
  if (NO_LLM) {
    for (const c of cands) log(`  ${String(c.score).padStart(3)} [${c.source}] ${c.title.slice(0, 50)}  命中:${c.hits.slice(0, 4).join('/')}`);
    return;
  }

  if (!process.env.DASHSCOPE_API_KEY) {
    console.error('❌ 缺少 DASHSCOPE_API_KEY（.env 或环境变量）—— 抽取无法进行，直接失败（不做静默降级）');
    process.exit(1);
  }
  log('\n═══ 抽取（' + cfg.llm.model + '） ═══');
  const year = new Date().getFullYear();
  // 跨年：192h 窗口在 1 月会覆盖去年底稿子 → 按事件日期年份落账（与 import.js 一致），不能全写当年文件
  const dbs = {};
  const dbOf = (y) => (dbs[y] ||= events.load(y));
  dbOf(year);   // 当年账本预热
  const results = [];
  let next = 0, ok = 0, failed = 0, added = 0, merged = 0;
  const newKeys = [];   // 本轮新增事件键（B 方案：只在有新增时通知）
  async function worker() {
    while (next < cands.length) {
      const it = cands[next++];
      try {
        // cninfo 只有标题 + PDF 直链 → 抽正文（金额/授权范围只在 PDF 里）
        if (it.titleOnly && /\.PDF$/i.test(it.url || '') && it.text.length < 200) {
          try { it.text = await pdfText(it.url, { maxPages: 6 }); } catch (e) { log(`    PDF 失败(${e.message.slice(0, 30)})，退回标题`); }
        }
        if (it.text) aliases.learn(`${it.title} ${it.text}`);      // 学「IBI324（OLN324）」这类改名配对
        const ev = await extractOne(it, cfg, { log });
        ev.company_raw = ev.company_cn || '';                 // 行主角 = 中国公司（MNC 只做 counterparty）
        ev.type = ev.company_cn ? ev.type : 'other';
        // 日期：LLM 常给「2023-12」「2026年11月」这类非标准值 → 回退文章日期，仍不合法则不入库
        const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
        const cand = String(ev.event_date || '').match(/\d{4}-\d{2}-\d{2}/)?.[0];
        const pub = String(it.published || '').slice(0, 10);
        ev.date = DATE_RE.test(cand || '') ? cand : (DATE_RE.test(pub) ? pub : '');
        if (ev.ok && !ev.date) { ev.ok = false; ev.needs_review = true; ev.review_why = '无有效日期'; }
        if (ev.ok) {
          ok++;
          if (!DRY) {
            const r = events.upsert(dbOf(Number(ev.date.slice(0, 4))), ev);
            if (r.action === 'added') { added++; newKeys.push(r.key); } else if (r.action === 'merged') merged++;   // refreshed（同键重跑）不计新增
          }
        } else failed++;
        results.push({ item: it, ev });
        log(`  ${ev.ok ? '✓' : '·'} [${it.source}] ${it.title.slice(0, 40)} ${ev.ok ? '→ ' + ev.type + ' ' + (ev.company_raw || '') : '(' + (ev.review_why || '跳过') + ')'}`);
      } catch (e) {
        failed++;
        results.push({ item: it, ev: { ok: false, needs_review: true, review_why: e.message.slice(0, 60) } });
        log(`  ⚠️ [${it.source}] ${it.title.slice(0, 36)} — ${e.message.slice(0, 60)}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(cfg.llm.concurrency || 3, cands.length) }, () => worker()));

  if (!DRY) for (const [y, d] of Object.entries(dbs)) events.save(Number(y), d);
  log(`\n抽取完成：有效 ${ok} / 复核 ${failed} | 账本新增 ${added} 合并 ${merged}${DRY ? '（--dry 未落盘）' : ''}`);

  // 运行档案：周报要用它报健康度（抓了 0 条 = 源/Key 出问题，必须一眼看出）
  if (!DRY) {
    const f = path.join(WS, 'output', 'history', 'preclinical', 'runs.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const runs = (() => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; } })();
    runs.push({
      at: new Date().toISOString(), env: require(path.join(WS, 'scripts', 'lib', 'wecom.js')).envOf(),
      raw: items.length, fresh: fresh.length, candidates: cands.length,
      valid: ok, failed, added, merged, new_keys: newKeys
    });
    fs.writeFileSync(f, JSON.stringify(runs.slice(-120), null, 1));
  }

  if (REPORT) {
    const out = path.resolve(WS, REPORT);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, renderReport(results, { SINCE_H, MIN_SCORE }));
    log(`复核表已写入 ${path.relative(WS, out)}`);
  }
})().catch(e => { console.error('❌', e.message); process.exit(1); });

function renderReport(results, meta) {
  const rows = results.map(({ item, ev }, i) => {
    const f = (k) => (ev[k] ? String(ev[k]).replace(/\|/g, '/').slice(0, 60) : '');
    return [
      i + 1,
      ev.ok ? '✅' : (ev.review_why === '非事件' ? '·' : '⚠️'),
      `[${item.source}] ${item.title.slice(0, 46).replace(/\|/g, '/')}`,
      f('type'), f('company_cn'), f('counterparty_raw'), f('asset_raw'), f('phase_raw'),
      [f('amount_upfront_raw'), f('amount_total_raw')].filter(Boolean).join(' / '),
      f('territory_raw'), f('evidence_quote'), ev.review_why || ''
    ].join(' | ');
  });
  const okN = results.filter(r => r.ev.ok).length;
  return [
    `# 临床前信号抽取复核（${new Date().toISOString().slice(0, 16)}）`,
    '',
    `窗口 ${meta.SINCE_H}h | 关键词阈值 ${meta.MIN_SCORE} | 共 ${results.length} 条 | 有效 ${okN} | 精确率 ${(100 * okN / Math.max(1, results.length)).toFixed(0)}%`,
    '',
    '判定标准：✅=是真事件且引文能回文；⚠️=模型说是事件但引文对不上（疑似幻觉）；·=模型判为非事件',
    '',
    '| # | 判 | 标题 | 类型 | 中国公司 | 对方 | 资产 | 阶段 | 金额 | 授权范围 | 引文 | 说明 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows
  ].join('\n');
}