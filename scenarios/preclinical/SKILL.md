# SKILL：管线交易信息（BD / 授权 / 融资 / 里程碑）

> **目录名 `scenarios/preclinical/` 是历史遗留**：最初只想抓"临床前"信号，后来业务确认**不区分临床前后**——只要中国公司的管线交易（含临床阶段、NDA 阶段）。对外名称统一为**「管线交易信息」**，落在「CSP管线商机」文档的第二张子表。

## 一句话定位

从公众号 + 上市公司公告 + 新闻聚合里抽取**中国公司的管线交易事件**，入本地事件账本，投影到企微子表供销售跟进。

与「临床阶段管线」（244 行，公司×资产，有 CDE 受理号 + 7 维评分）的分工：

| | 临床阶段管线 | 管线交易信息 |
|---|---|---|
| 一行 | 公司 × 资产 | **一次事件**（公司×资产×类型×日期） |
| 来源 | CDE 受理（法定、有受理号） | 新闻/公告（可能只有传闻） |
| 判据 | 7 维评分卡 | 无评分，人工判断 |
| 表 | 子表 1（24 列） | 子表 2（26 列） |

## 日常运行

```bash
node scenarios/preclinical/run.js --since-hours 192            # 每周：抓取 → 过滤 → 抽取 → 入账本（192h=8天，留跨周缓冲）
node scenarios/preclinical/run.js --limit 50 --dry --report output/preclinical/review.md   # 只看不写，出人工复核表
node scenarios/preclinical/run.js --no-llm                     # 只验证数据源（不需要 Key）
node scenarios/preclinical/sync.js                             # 账本 → 子表（窗口 400 天 ∪ 有反馈）
node scenarios/preclinical/sync.js --dry-run

# 换姿势
--source cninfo        只看 cninfo 公告
--min-score 6          提高关键词阈值（少而精）
--recheck              （仅 enrich 类脚本有）重查已抽过的
```

通知（B 方案：只在本轮有新增事件时推群，安静日不打扰；只 prod 推，dev 只打印）：

```bash
node scenarios/preclinical/digest.js --new-only        # cron 用：读 runs.json 末条 new_keys，无新增则静默
node scenarios/preclinical/digest.js                   # 手动周报：最近 7 天汇总（含健康度）
node scenarios/preclinical/digest.js --days 14 --send  # 强制推送（含 dev，慎用）
```

`weekly.js` 第三步走 `--new-only`：run.js 把本轮新增事件键落在 `runs.json` 的 `new_keys`，有新增才推「管线交易新增 N 条」。
手动周报顶部带健康度（抓取 N / 过闸 M / 事件 K）——抓 0 条或抽 0 条会红色告警，发现源/Key 失效。

## 三个 cron 与互斥

三个场景共用一台机器、两处会互相干扰：**Chrome（CDP 9223）** 与 **企微 token 缓存**。
所以**必须串行**且时间错开；管线交易只用 HTTP，不受 Chrome 影响。

本场景只用 HTTP，不与管线/主表抢 Chrome。**cron 的唯一出处是 `docs/cron.md`**（含 PATH、flock、上线验证），不在此重复。

## 数据源

| 源 | 形态 | 说明 |
|---|---|---|
| 公众号（14 个，内网 wechat2RSS，`127.0.0.1:18002`） | 全文 HTML → 纯文本 | 有 `WECHAT2RSS_TOKEN` 走 `/api/query?bid&after`（按时间查任意区间，**突破 20 条上限**，含原文链接）；无 token 退回 RSS feed（每号最近 20 条） |
| cninfo 巨潮公告检索 | 标题 + PDF | 一手法定披露，覆盖沪/深/创/科创/**港股**（`pageColumn=HKZB`）；标题检索很粗，必须过行业过滤 |
| Google News RSS | 只有标题 | 只做线索发现；feed 内声明"仅个人非商业使用"，不长期囤 |

**不接**：HKEXnews（ToS 禁转载 + Akamai 封锁，且 cninfo 已覆盖港股）、CNIPA（瑞数 + 需登录）、医药魔方系（协议 2.4 条禁自动化）、ASCO/ESMO/AACR（403/SPA 空壳）、逐家爬 biotech 官网（WAF/空壳）。

## 处理链

```
① 抓取        lib/rss.js（公众号 + Google News） / lib/cninfo.js（公告，行业过滤）
② 过滤        lib/filter.js：时间窗 → 医药语境闸门（PHARMA/NOT_PHARMA）→ 关键词打分 → 标题归一去重
③ 抽正文      lib/pdf.js：cninfo 公告抓 PDF 前 6 页（pdfminer.six，Python 侧依赖）
④ 抽取        lib/extract.js：deepseek-v4.1-flash-1017（enable_thinking=false）
              输出 is_event/type/company_cn/counterparty/asset/剂型/阶段/金额/授权范围/引文
⑤ 校验        引文必须能回文（严格子串 → 4-gram 70% 兜底）；对不上 → needs_review，不入库
⑥ 入库        lib/events.js：键 EVT|公司|资产|类型|日期；±3 天 + 代号交集合并
⑦ 投影        sheet.js：窗口 400 天（一年）∪ 有反馈；缩表护栏（腰斩拒绝）
```

### 历史补录（`import.js`，不走抓取链）

公众号走 `/api/query` 可按 `after` 查任意历史区间（需 `WECHAT2RSS_TOKEN`）；但**只在公众号发、未被订阅收录**的交易仍拿不到，网络检索能补，于是留了一条补录通道：

```bash
node scenarios/preclinical/import.js --file /tmp/research-bd.json [--file b.json] [--dry-run]
```

- 产出方可以是 subagent / 人工检索，格式同抽取结果的一个子集（见脚本头注释）
- **同一套账本、同一套 EVT 键与去重**：表里与采集行无差别，靠 `source_type: research` 溯源
- **引句必须回文**：脚本抓 URL 原文校验（复用 `extract.quoteOk`），对不上即拒绝，不入库
- 金额只做"原文 → 百万美元"换算（固定汇率 7.2，仅供排序），`territory_scope`/`china_rights`/`therapeutic_area` 一律 unknown（不推断）
- 拒绝原因与「疑似跨月重复」写到 `output/preclinical/import-review-<日期>.md`
- **定位是补历史**，不替代周频采集：漏报率比自动采集高（很多交易只在公众号发）

### 抽取的硬规则（写进 prompt，直接决定精确率）

1. **必须是中国公司做交易**（授出/引进/融资/里程碑/合作）。MNC 在中国的采购 → 非事件；MNC 只能当"对方"。
2. 综述/盘点/周报/书评/评论（标题含"一周药闻/盘点/汇总/大会/解读/好书推荐/为什么"）→ 非事件。
3. 临床前数据读出、会议报告 → 算 `milestone`（早期信号）。
4. 金额用原文写法，不换算。
5. **剂型只抽原文写明的**，没写就空（不猜）。展示时再从资产名/标题按词表兜底（`HSK47388片`→片剂、`SIM0725注射液`→注射液）。
6. **金额只能由原文换算**，原文没写就 null；金额/授权范围原文必须能在正文里找到，否则代码清空（防编造）。
7. 枚举字段走白名单校验，越界归"未知/其他"；金额上限 20 亿美元百万（防「3 亿」被写成 3 亿百万）。

## 子表 26 列（含系统留痕 4 列：创建人/时间、最后编辑人/时间，企微自动维护）

```
事件键 | 事件日期 | 类型 | 中国公司 | 对方 | 对方类型 | 资产/代号 | 剂型 | 治疗领域 | 阶段
| 首付款(百万美元) | 交易总额(百万美元) | 金额原文 | 授权范围 | 中国权益 | 摘要 | 已在资产表 | 来源   ← pipeline 独占写（18）
是否已有客户 | 跟进状态 | 负责人 | 备注                                                        ← 销售手填（4）
```

- `对方类型`：MNC / 中国药企 / 投资机构 / **NewCo** / CDMO（NewCo 是近两年出海主流玩法）
- `授权范围`：全球 / 大中华区以外 / 含大中华区 / 区域性 / 未知
- `中国权益`：保留 / 已授出 / 未知——**只有原文写明才填，看不出来一律未知**（最禁止推断的字段）
- `已在资产表`：自动比对「临床阶段管线」账本（公司走 bigpharma 别名组、资产走代号别名组），
  命中=已有上下文的资产（老客户/在跟品种），未命中=新冒出来的
- `治疗领域`：肿瘤/自免炎症/代谢减重/CNS/呼吸/感染疫苗/心血管肾病/眼科（剂型+适应症决定包材选型）

- `类型`：授权出海 / 引进 / 融资 / 里程碑 / 合作
- `阶段`：临床前 / IND / I期 / II期 / III期 / NDA-上市（正则按 **III→II→I** 降序匹配，否则 `III期` 会被 `I期` 抢走）
- `是否已有客户`：**销售手填**，不自动比对现有商机表（销售认定的是真实客户，不等于表里的行）

## 关键约束（踩过的坑）

| 坑 | 现状 |
|---|---|
| 企微 API **不能重命名子表**（`update_sheet` 报 worksheet not exist） | 名字在界面手动改 |
| `add_fields` 是**前插**；一次删光字段报 `2000055` | 改列顺序 → 删字段分批（5 个/批，留主字段），再倒序添加；行由账本重建 |
| 单选写入必须用**服务端选项 id** | `loadOpts(getFields())` 后取 id，用文本会被 `2022013` 拒绝 |
| 跨年账本 | `sync.js` 载入**当年 + 去年**，否则 1 月 1 日会清空子表 |
| 公众号反爬 | 无法按 URL 回补历史正文（mp.weixin.qq.com 直连返回验证页）→ 剂型靠"LLM + 词表"两级 |
| 资产改名（IBI324→OLN324） | `lib/aliases.js` 从「A（B）」「A/B」自动学配对，存 `config/preclinical-asset-aliases.json` |
| 错并比漏并更贵 | 任一侧没抽到资产就不合并；无有效日期不合并 |

## 未做

- 销售反馈不回流账本（nitrosamine/pipeline 都有 `feedback*.json`，这里没有）——等销售真开始填再做
- 金额/剂型一旦写错改不回来（fill-forward-only），只能人工改表
- 月度/历史视图：cninfo 支持任意日期区间；公众号有 token 时 `/api/query` 也可按时间回溯（无 token 才受 RSS 20 条限制）