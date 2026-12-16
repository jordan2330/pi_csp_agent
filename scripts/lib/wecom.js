/**
 * 企业微信 API 客户端 —— 智能表格（唯一交付物的新形态）+ 群机器人推送
 *
 * 凭证（.env 或环境变量）：WECOM_CORPID / WECOM_SECRET（见 .env.example）
 * 运行时资源（init 后自动生成，gitignore；WECOM_ENV 选环境，缺省 prod）：
 *   config/wecom.json          { docid, sheet_id, url, env, host }   生产
 *   config/wecom.<env>.json    同上，其他环境（如 wecom.dev.json）
 *   config/.wecom_token.json   access_token 缓存（提前 5 分钟刷新）
 *
 * API 要点（对照 2026-01 官方文档）：
 *   - 记录值 value 格式：文本 [{type:'text',text}]、链接(URL字段) [{type:'url',text,link}]、
 *     单选/多选 [{id,text}]（id 必须来自字段已有选项）、日期 毫秒时间戳字符串、
 *     人员 [{user_id}]、复选框 bool、数字 double
 *   - get_records 每页最多 1000（不传 limit 也是 1000），返回记录含 creator_name/updater_name/update_time
 *     —— "谁在什么时候改了哪行" 是表格原生能力，无需自己记
 *   - update_records 按 record_id + values 更新：**未传的字段保留原值**（字段级合并）
 *     → pipeline 只写数据列，永不覆盖销售填写的反馈列（PoC verify-update 专门验证此语义）
 *   - 系统字段（创建/修改人、创建/修改时间）由表格自动维护，API 不可写
 *
 * 前置（管理后台一次性）：见 .env.example 注释
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const WS = path.resolve(__dirname, '..', '..');
const TOKEN_FILE = path.join(WS, 'config', '.wecom_token.json');
const QYAPI = 'https://qyapi.weixin.qq.com/cgi-bin';

// ── .env 极简解析（无依赖）：KEY=VALUE，忽略注释与空行；已存在于环境变量的不覆盖 ──
function loadEnv(file = path.join(WS, '.env')) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) { /* 无 .env 时走环境变量 */ }
}

function cred() {
  loadEnv();
  const corpid = process.env.WECOM_CORPID, secret = process.env.WECOM_SECRET;
  if (!corpid || !secret) {
    throw new Error('缺少 WECOM_CORPID / WECOM_SECRET —— 复制 .env.example 为 .env 并填入（详见文件内注释）');
  }
  return { corpid, secret };
}

// ── 环境隔离：WECOM_ENV 选目标环境（缺省 prod，路径与老版本一致 → 生产机零迁移）──
//   prod  → config/wecom.json        dev → config/wecom.dev.json（config/wecom*.json 已 gitignore）
//   刻意不做跨环境回退：dev 身份下生产 docid 不可达
function envOf() {
  loadEnv();
  const e = process.env.WECOM_ENV || 'prod';
  if (!/^[a-zA-Z0-9_-]+$/.test(e)) throw new Error(`WECOM_ENV 非法: ${e}（只允许字母数字 _ -）`);
  return e;
}
function cfgFile() {
  const e = envOf();
  // WECOM_TABLE 可选第二轴：多场景各一张表（如 pipeline → config/wecom-pipeline.json）
  const t = process.env.WECOM_TABLE ? `-${process.env.WECOM_TABLE.replace(/[^a-zA-Z0-9_-]/g, '')}` : '';
  return path.join(WS, 'config', e === 'prod' ? `wecom${t}.json` : `wecom${t}.${e}.json`);
}

// ── 运行时资源（docid/sheet_id）：原子写，同 history.js 风格 ──
function readCfg() { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { return {}; } }
function writeCfg(cfg) {
  const f = cfgFile(), tmp = f + '.tmp';
  // 盖章：记录这张表属于哪个环境/哪台机器，guardWrite 据此拒绝跨机写入
  fs.writeFileSync(tmp, JSON.stringify({ ...cfg, env: envOf(), host: os.hostname() }, null, 2));
  fs.renameSync(tmp, f);
}

/**
 * 破坏性写入前的环境/归属校验（只读命令不调用）
 * @param {string} action init | sync | reorder
 * @param {{requireCfg?: boolean}} [opts] requireCfg=false 用于 init（允许本环境尚无配置）
 */
function guardWrite(action, { requireCfg = true } = {}) {
  const cfg = readCfg();
  const env = envOf(), host = os.hostname(), file = path.basename(cfgFile());
  if (!cfg.docid) {
    if (requireCfg) throw new Error(`${action} 失败：${file} 未初始化 —— 先跑 WECOM_ENV=${env} node scripts/wecom-sync.js init`);
    return cfg;
  }
  if ((cfg.env || 'prod') !== env) throw new Error(
    `拒绝写入（${action}）：${file} 属于 env=${cfg.env || 'prod'}，当前 WECOM_ENV=${env}。\n` +
    `  → 用对应环境：WECOM_ENV=${cfg.env || 'prod'} node scripts/wecom-sync.js ${action}\n` +
    `  → 或在本环境建自己的表：WECOM_ENV=${env} node scripts/wecom-sync.js init`);
  if (cfg.host && cfg.host !== host && process.env.WECOM_ADOPT !== '1') throw new Error(
    `拒绝写入（${action}）：目标表由主机「${cfg.host}」创建，本机是「${host}」。\n` +
    `  · 开发/测试：WECOM_ENV=dev node scripts/wecom-sync.js init   （建独立测试表，生产零风险）\n` +
    `  · 本机确为新的生产机：WECOM_ADOPT=1 node scripts/wecom-sync.js init <docid>   （一次性接管）\n` +
    `  只读命令（status / feedback / checkip）不受影响。`);
  return cfg;
}

/** 写操作首行横幅：把「我在写哪张表」打出来（可见性 > 拦截） */
function targetLine(cfg) {
  return `目标表: env=${envOf()} host=${os.hostname()} docid=${(cfg.docid || '').slice(0, 12)}… | ${cfg.url || '(无 url)'}`;
}

// ── access_token（缓存 + 提前 5 分钟刷新）──
async function getToken() {
  const cached = (() => { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return null; } })();
  if (cached && cached.expires_at - Date.now() > 5 * 60 * 1000) return cached.access_token;

  const { corpid, secret } = cred();
  const res = await fetch(`${QYAPI}/gettoken?corpid=${encodeURIComponent(corpid)}&corpsecret=${encodeURIComponent(secret)}`);
  const data = await res.json();
  if (data.errcode !== 0) throw new Error(`gettoken 失败: ${data.errcode} ${data.errmsg}（可信IP未配/凭证错误是常见原因）`);
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in || 7200) * 1000
  }));
  return data.access_token;
}

// ── 通用请求：errcode 非 0 一律抛错（含 errcode/errmsg，便于定位可信IP等问题）──
async function api(pathname, body = null) {
  const token = await getToken();
  const url = `${QYAPI}${pathname}${pathname.includes('?') ? '&' : '?'}access_token=${token}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  const data = await res.json();
  if (data.errcode !== 0) throw new Error(`${pathname} 失败: ${data.errcode} ${data.errmsg}`);
  return data;
}

// ── 记录值构造器（写到智能表格的 value 必须严格符合字段类型）──
const V = {
  text: (s) => (s == null || s === '') ? [] : [{ type: 'text', text: String(s) }],
  url: (text, link) => [{ type: 'url', text: String(text || link), link }],
  date: (d) => (d == null || d === '') ? '' : String(new Date(d).getTime()), // 毫秒时间戳字符串
  select: (opt) => opt ? [{ id: opt.id, text: opt.text }] : [],              // opt 来自 getFields 的 options
  user: (userid) => (userid ? [{ user_id: userid }] : []),
  checkbox: (b) => !!b
};
// 从 getRecords 返回值中提取纯文本（值可能是 [{type:'text',text}] / [{text}] / 原始值）
function plain(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(x => x.text ?? x.id ?? x.user_id ?? '').join(' ');
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

// ── 智能表格操作 ──
const sheet = {
  /** 新建智能表格（doc_type=10）；admin_users 传 userid 列表可直接设为管理员 */
  createDoc: (docName, adminUsers = []) => api('/wedoc/create_doc', {
    doc_type: 10, doc_name: docName, ...(adminUsers.length ? { admin_users: adminUsers } : {})
  }),
  getSheets: (docid) => api('/wedoc/smartsheet/get_sheet', { docid }),
  getFields: (docid, sheetId) => api('/wedoc/smartsheet/get_fields', { docid, sheet_id: sheetId }),
  addFields: (docid, sheetId, fields) => api('/wedoc/smartsheet/add_fields', { docid, sheet_id: sheetId, fields }),
  updateFields: (docid, sheetId, fields) => api('/wedoc/smartsheet/update_fields', { docid, sheet_id: sheetId, fields }),
  deleteFields: (docid, sheetId, fieldIds) => api('/wedoc/smartsheet/delete_fields', { docid, sheet_id: sheetId, field_ids: fieldIds }),
  /** 单次 ≤500 行（官方建议）；超出自动分批 */
  addRecords: (docid, sheetId, records) => batchCall('/wedoc/smartsheet/add_records', docid, sheetId, records, 500),
  updateRecords: (docid, sheetId, records) => batchCall('/wedoc/smartsheet/update_records', docid, sheetId, records, 500),
  /** 删除记录（也按 500 分批：add/update 已落库后 delete 报错会留半更新态） */
  deleteRecords: async (docid, sheetId, recordIds) => {
    for (let i = 0; i < recordIds.length; i += 500) {
      await api('/wedoc/smartsheet/delete_records', { docid, sheet_id: sheetId, record_ids: recordIds.slice(i, i + 500) });
    }
  },
  /** 全量拉取（自动翻页，每页 1000） */
  async getRecords(docid, sheetId, { fieldTitles, viewId } = {}) {
    const out = [];
    let offset = 0;
    for (;;) {
      const data = await api('/wedoc/smartsheet/get_records', {
        docid, sheet_id: sheetId, key_type: 'CELL_VALUE_KEY_TYPE_FIELD_TITLE',
        ...(fieldTitles ? { field_titles: fieldTitles } : {}),
        ...(viewId ? { view_id: viewId } : {}),
        offset, limit: 1000
      });
      out.push(...(data.records || []));
      if (!data.has_more || !(data.records || []).length) break;
      offset = data.next != null ? data.next : offset + (data.records || []).length;
    }
    return out;
  },
  /** 文档成员管理：update 列表元素 { userid, auth }（auth 7=可编辑，见 doc_get_auth 文档） */
  modMember: (docid, updateFileMemberList) => api('/wedoc/mod_doc_member', {
    docid, update_file_member_list: updateFileMemberList.map(m => ({ type: 1, ...m }))
  })
};

async function batchCall(pathname, docid, sheetId, records, size) {
  const results = [];
  for (let i = 0; i < records.length; i += size) {
    const data = await api(pathname, {
      docid, sheet_id: sheetId, key_type: 'CELL_VALUE_KEY_TYPE_FIELD_TITLE',
      records: records.slice(i, i + size)
    });
    results.push(...(data.records || []));
  }
  return results;
}

// ── 群机器人推送（webhook key 认证，不占可信 IP、零管理后台配置）──
const webhook = {
  async send(content, { key, msgtype = 'markdown' } = {}) {
    loadEnv();
    key = key || process.env.WECOM_WEBHOOK_KEY;
    if (!key) throw new Error('缺少 WECOM_WEBHOOK_KEY（.env 或参数）');
    // 兼容直接粘贴完整 webhook URL（?key=xxx）的情况
    if (/^https?:/.test(key)) {
      const m = key.match(/[?&]key=([^&\s]+)/);
      if (m) key = m[1];
    }
    const res = await fetch(`${QYAPI}/webhook/send?key=${key}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype, [msgtype]: { content } }), signal: AbortSignal.timeout(15000)
    });
    const data = await res.json();
    if (data.errcode !== 0) throw new Error(`webhook 发送失败: ${data.errcode} ${data.errmsg}`);
    return data;
  }
};

// 系统留痕 4 列（企微自动维护，不需写值）：三张表共用，放最右。创建时间=行首次入库；最后编辑时间=数据最近一次变化
const SYSTEM_FIELDS = [
  { field_title: '创建人', field_type: 'FIELD_TYPE_CREATED_USER' },
  { field_title: '创建时间', field_type: 'FIELD_TYPE_CREATED_TIME', property_created_time: { format: 'yyyy-mm-dd hh:mm' } },
  { field_title: '最后编辑人', field_type: 'FIELD_TYPE_MODIFIED_USER' },
  { field_title: '最后编辑时间', field_type: 'FIELD_TYPE_MODIFIED_TIME', property_modified_time: { format: 'yyyy-mm-dd hh:mm' } }
];
const SYSTEM_TITLES = new Set(SYSTEM_FIELDS.map(f => f.field_title));

module.exports = { api, getToken, cred, loadEnv, readCfg, writeCfg, cfgFile, envOf, guardWrite, targetLine, sheet, webhook, V, plain, SYSTEM_FIELDS, SYSTEM_TITLES };