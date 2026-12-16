'use strict';
/** RSS 抓取与解析（零依赖）：公众号（wechat2RSS）+ Google News */

const { htmlToText, stripWechatHeader } = require('./text');

const UA = { 'user-agent': 'pi-csp-agent/1.0 (internal sales-lead research)' };

// rss_base 可被 WECHAT2RSS_BASE 覆盖：开发机走 portproxy 127.0.0.1:18002，生产机无 portproxy 时直指内网服务
const rssBase = (cfg) => process.env.WECHAT2RSS_BASE || cfg.rss_base;

// 硬编码正则（不用 new RegExp(tag)：避免动态正则带来的 ReDoS 风险）
const FIELDS = {
  title: /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i,
  link: /<link[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i,
  pubDate: /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i,
  description: /<description[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i,
  'content:encoded': /<content:encoded[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content:encoded>/i,
  guid: /<guid[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/guid>/i
};
function pick(xml, tag) {
  const re = FIELDS[tag];
  if (!re) return '';
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function parseItems(xml) {
  return String(xml || '').split(/<item[\s>]/i).slice(1).map(seg => `<item>${seg}`)
    .map(seg => {
      const raw = pick(seg, 'content:encoded') || pick(seg, 'description');
      const text = stripWechatHeader(htmlToText(raw));
      const title = htmlToText(pick(seg, 'title'));
      const pub = pick(seg, 'pubDate') || pick(seg, 'dc:date');
      const t = Date.parse(pub);
      return {
        title,
        text,
        url: pick(seg, 'link') || pick(seg, 'guid'),
        published: Number.isFinite(t) ? new Date(t).toISOString() : null
      };
    })
    .filter(it => it.title);
}

async function fetchFeed(url, { timeoutMs = 25000 } = {}) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseItems(await res.text());
}

async function fetchWechat(cfg, log = () => {}) {
  const out = [];
  for (const [name, id] of Object.entries(cfg.feeds)) {
    try {
      const items = (await fetchFeed(`${rssBase(cfg)}/${id}.xml`)).slice(0, cfg.limits?.max_per_feed || 20);
      out.push(...items.map(it => ({ ...it, source: name })));
      log(`  ${name}: ${items.length} 条`);
    } catch (e) {
      log(`  ⚠️ ${name}: ${e.message}（跳过）`);
    }
  }
  return out;
}

// wechat2RSS /api/query：按发布时间查任意区间（突破 RSS 每号 20 条上限），含全文 + 原文链接。
// 逐号查（bid）避免拉进全部订阅号的无关文章；after=YYYYMMDD（该日 0 点之后）。
async function fetchWechatQuery(cfg, { after, log = () => {} } = {}) {
  const root = String(rssBase(cfg) || '').replace(/\/feed\/?$/, '');
  const token = process.env.WECHAT2RSS_TOKEN;   // 唯一来源（run.js 有 token 才调 query）
  if (!token) throw new Error('缺少 WECHAT2RSS_TOKEN（.env）');
  if (!/^\d{8}$/.test(String(after))) throw new Error(`after 需 YYYYMMDD，实得 ${after}`);
  const out = [];
  for (const [name, id] of Object.entries(cfg.feeds)) {
    try {
      const url = `${root}/api/query?k=${encodeURIComponent(token)}&bid=${id}&after=${after}&content=1`;
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j.err) throw new Error(String(j.err));
      const items = (j.data || []).map(a => ({
        title: htmlToText(a.title || ''),
        text: stripWechatHeader(htmlToText(a.content || a.desc || '')),
        url: a.link || '',
        published: a.created && Number.isFinite(Date.parse(a.created)) ? new Date(a.created).toISOString() : null,
        source: name
      })).filter(it => it.title);
      out.push(...items);
      log(`  ${name}: ${items.length} 条`);
    } catch (e) {
      log(`  ⚠️ ${name}: ${e.message}（跳过）`);
    }
  }
  return out;
}

async function fetchGoogleNews(cfg, log = () => {}) {
  const out = [];
  for (const g of cfg.google_news || []) {
    try {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(g.q)}&hl=${g.hl}`;
      const items = await fetchFeed(url);
      // Google News 的 title 尾部带「 - 媒体名」，link 是跳转链接
      out.push(...items.map(it => ({ ...it, source: it.title.split(' - ').pop(), google: true, titleOnly: !it.text })));
      log(`  G:${g.q.slice(0, 16)}: ${items.length} 条`);
    } catch (e) {
      log(`  ⚠️ G:${g.q.slice(0, 16)}: ${e.message}（跳过）`);
    }
  }
  return out;
}

module.exports = { parseItems, fetchFeed, fetchWechat, fetchWechatQuery, fetchGoogleNews };