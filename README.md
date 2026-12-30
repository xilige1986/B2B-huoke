# B2B-huoke · 本地可视化外贸买家挖掘与跟进工具

> 基于 [Tommy-old/b2b-buyer-discovery](https://github.com/Tommy-old/b2b-buyer-discovery) 深度改造的**本地客户开发工具**。以「我们销售的产品」为起点，由 AI 按真实买家的网页自述文案建议搜索词，用 Google 标准参数单次检索，经规则 + AI 双层筛选后写入本地 SQLite 线索库，支持待跟进队列、分类归档、备注、批量操作与按需导出 CSV。

- **纯本地运行**：面板、线索库、缓存都在自己电脑上；API Key 只存本地 `.env`，不会上传
- **额度友好**：每轮挖掘仅消耗 **1 次** Google SERP 查询（命中缓存为 0 次），后期判断交给 AI
- **产品驱动**：中文输入产品、可选关键词输出语言；产品资料与对应关键词一起保存到 SQLite，下次直接选用
- **授权与用量**：Ed25519 离线 License（机器码绑定 / 到期 / 轮数上限）+ SQLite 用量明细与 CSV 报告

---

## 1. 安装方法

### 环境要求

- **Node.js 22+**（需使用内置的 `node:sqlite` 存储线索，无需额外安装数据库）
- npm（随 Node.js 自带）

### 安装步骤

```bash
# 1. 克隆仓库
git clone https://github.com/xilige1986/B2B-huoke.git
cd B2B-huoke

# 2. 安装依赖
npm install

# 3. 复制配置模板并填写密钥
cp .env.example .env          # Windows PowerShell: copy .env.example .env
```

编辑 `.env`，**至少填写以下两项**：

| 配置项 | 用途 | 说明 |
|---|---|---|
| `SERPER_API_KEY` | Google 搜索 | 推荐，注册即送 2500 次免费查询 |
| `DEEPSEEK_API_KEY` | AI 评分、关键词建议、开发信 | 国内可直接注册，按 token 计费，费用远低于按次搜索 |

可选：`SERPAPI_KEY` 作为搜索后备（Serper 额度耗尽时自动切换，免费 250 次/月）。

> `.env` 已在 `.gitignore` 中排除，提交和推送都不会包含你的密钥。

### 启动面板

```bash
npm run ui
```

浏览器打开 **http://127.0.0.1:3456** 即可使用，全程无需命令行操作。按 `Ctrl+C` 关闭面板，不影响已保存的线索数据。

> 默认开启本地授权校验（`LICENSE_REQUIRED=true`）。首次打开请按第 7 节激活 License：把面板左栏「授权与用量」中显示的机器码发给授权方，收到 `B2BLIC1...` 令牌后粘贴激活即可；自用或本地开发调试可在 `.env` 临时设 `LICENSE_REQUIRED=false`。

---

## 2. 面板使用说明

### 步骤 1：填写销售的产品

在「**我们销售的产品**」输入你要出口的产品（**支持中文**，多个产品用分号分隔，例如 `LED球泡灯；LED面板灯`），选择「**AI 建议输出语言**」（默认**英语**，可选西/葡/德/法/中等多种语言或 `auto` 按 `gl/hl` 自动）。

点「**保存产品资料**」把产品写入 SQLite，画面会提示「✓ 已保存到 SQLite」。保存后可直接从「**已存产品**」下拉选择历史产品，选择时会连带恢复上次为该产品生成的关键词。产品资料同时用于 AI 评分、关键词建议与开发信，下次打开面板自动回填。

### 步骤 2：让 AI 建议搜索词

点「**AI 建议关键词**」生成 12 条**买家视角**搜索词，分三类：

| 分组 | 含义 |
|---|---|
| ① 贸易商 / 进口商自述 · 主力 | 进口商、经销商、批发商在官网/招采页上的身份与采购自述 |
| ② 明确采购 / 招标文书 | 求购、RFQ、招标公告中的需求表述 |
| ③ 终端使用 / 选型讨论 | 终端工厂、工程方讨论选型与采购的页面 |

- **默认只显示第 1 条**，点该条右侧「**展开全部 (12) ▾**」查看全部，展开后可点「**收起 ▴**」回到单条
- 点击任意一条即自动填入下方 `q`；点「**换一批**」可忽略缓存重新生成
- 为什么不是「买家在搜索框里输入的词」：那样搜到的多是卖家 SEO 推广页；用买家自己发布的网页文案去搜，才能召回真正的采购方页面

### 步骤 3：设定 Google 标准 URL 参数

面板按 Google 标准搜索链接组织参数，并实时预览 `https://www.google.com/search?q=...&gl=...&hl=...&num=...`：

| 参数 | 说明 |
|---|---|
| `q · 搜索关键词` | 直接填写，或点选上方 AI 建议 |
| `gl · 目标国家` | **唯一决定目标市场**（41 国可选，如 `PE` 秘鲁、`DE` 德国），`q` 按原词搜索，不额外拼市场词 |
| `hl · 界面语言` | Google 界面语言（15 种或 `auto`），只影响搜索界面，不改变关键词语言 |
| `num · 结果条数` | 10 / 20 / 30 / 50 / 100 |

再设定「**最低意向分**」（0–10，默认 5，越低线索越多）。

### 步骤 4：开始挖掘线索

点「**开始挖掘线索**」，下方实时滚动日志，完成后显示**本轮 SERP 消耗次数**。日志可看到搜索、规则预筛、AI 评分、联系方式复核与缓存命中情况。

### 步骤 5：管理待跟进线索

所有线索自动存入本地 SQLite（`data/leads.sqlite`），默认进入「**待跟进**」队列（仅 `新线索` 且未归类为「已归档」）：

- 视图切换：`待跟进` / `高意向` / `有联系方式` / `价格询盘` / `已跟进` / `已归档` / `全部记录`
- 每行可改**跟进状态**（新线索 / 已联系 / 已回复 / 报价中 / 无效）、**分类**、写**备注**、**删除**，或点「✓ 标为已联系」快捷处理
- 状态改为非「新线索」或归类为「已归档」后，**立即从待跟进列表移出**；可在「已跟进」「已归档」查看或改回
- 支持自定义分类与勾选后的**批量改状态 / 批量归类 / 批量删除**

### 步骤 6：按需导出 CSV

挖掘结果**默认只入 SQLite，不自动生成 CSV**。需要时选择导出范围（`导出当前列表` / `导出全部线索` / `仅导出已勾选`）后点「**导出 CSV**」，下载含状态、分类、标签、备注、公司、邮箱、电话、WhatsApp 链接、意向分、开发信等 30 列的 UTF-8 BOM 表格，可直接用 Excel 打开。

---

## 3. 挖掘与筛选逻辑

```
1 次 Google 搜索(q/gl/hl/num)
   → URL 去重 + 平台/电商域名过滤
   → 标题/摘要本地规则预筛（先剔除明显的供应商/电商页）
   → 抓正文与 Contact/About 页，正则提取邮箱/电话/WhatsApp
   → 规则引擎 + DeepSeek AI 双层评分
   → AI 在同一轮复核候选联系方式（只确认、不编造）
   → 高意向线索生成个性化开发信
   → 写入 SQLite 待跟进队列
```

- **先剔供应商，再评买家**：制造商推广、工厂报价、电商目录、Alibaba 等平台页会被过滤；经销商 / 进口商 / 贸易商 / 批发商视为**高价值采购买家**（他们批量进货转售），不会误判成供应商
- **联系方式不编造**：AI 只从页面已提取到的候选中挑出真正属于该买家的值，代码层再做交集校验，杜绝虚构邮箱和电话
- **开发信**：按已保存的卖家产品与公司资料，为达到开发信分数阈值的线索生成个性化英文/西语邮件草稿

---

## 4. 搜索额度与本地缓存

| 项目 | 说明 |
|---|---|
| 每轮 SERP 消耗 | **1 次**（命中缓存 **0 次**）；早期逐条补查联系方式的 `1 + 2×线索数` 已取消 |
| 缓存 TTL | 默认 **72 小时**，覆盖 `search / page / score / email / keyword` 五类，控制台可查看与一键清空 |
| 额度耗尽保护 | Serper 返回 429/403 时不盲目重试；若配置 `SERPAPI_KEY` 则自动切换 SerpApi 续跑 |
| 可选深度补全 | 如需给个别线索补漏，可设 `CONTACT_ENRICH_LIMIT=2`（最多对 2 条高分且无联系方式的线索各补 1 次查询），默认 `0` |

按每轮 1 次估算，Serper 免费 2500 次额度约可运行 2500 轮；重复关键词命中缓存不扣额度。

---

## 5. 命令行用法（可选）

面板之外，也支持命令行批量运行：

```bash
npm run hunt -- --keyword "LED bulb importer" --gl PE --hl en --num 10 --score 5
```

| 参数 | 说明 |
|---|---|
| `--keyword` | 搜索词（不传则用 `INDUSTRY_KEYWORDS` 或默认关键词） |
| `--gl` | Google 目标国家码，指定后进入标准 URL 模式 |
| `--hl` / `--num` | 界面语言 / 结果条数 |
| `--score` | 最低意向分（0–10） |
| `--url` | 直接传完整 Google 搜索 URL，自动解析 `q/gl/hl/num` |
| `--csv` | 追加此参数才自动导出 CSV；默认只写 SQLite |

---

## 6. 主要配置项（`.env`）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `SERPER_API_KEY` | — | 搜索主通道（推荐） |
| `SERPAPI_KEY` | — | 搜索备用通道，Serper 额度耗尽时自动切换 |
| `DEEPSEEK_API_KEY` | — | AI 评分 / 关键词 / 开发信 |
| `DEEPSEEK_MODEL` | `deepseek-flash` | AI 模型 |
| `MIN_SCORE` | `5` | 最低意向分 |
| `GOOGLE_GL` / `GOOGLE_HL` / `GOOGLE_NUM` | 空 / 空 / `10` | 面板默认 Google 参数 |
| `CACHE_ENABLED` / `CACHE_TTL_HOURS` | `true` / `72` | 本地缓存开关与小时数 |
| `CONTACT_ENRICH_LIMIT` | `0` | 额外联系方式补全上限（0 = 完全由 AI 复核页面） |
| `SEARCH_CONCURRENCY` / `FETCH_CONCURRENCY` / `AI_CONCURRENCY` | `3 / 6 / 4` | 并发度 |
| `MAIL_MIN_SCORE` | `7` | 生成开发信的最低意向分 |
| `PORT` | `3456` | 面板端口 |
| `EXPORT_DIR` | `~/Desktop/矿机客户线索` | 旧版 CLI 自动导出目录（面板导出走浏览器下载） |
| `LICENSE_REQUIRED` | `true` | 是否启用本地授权校验（仅开发调试设 `false`） |
| `LICENSE_PUBLIC_KEY_PATH` | `config/license-public.key` | 验签公钥路径 |
| `LICENSE_PRIVATE_KEY_PATH` | `data/license-private.key` | 签发私钥路径（仅授权方） |
| `SERP_UNIT_COST_USD` | `0.001` | 用量报告中的单次 SERP 成本估算 |

`sellerProducts` 等产品资料以 SQLite 为准，`.env` 的 `SELLER_PRODUCTS` 仅作首次回退。

---

## 7. 本地授权与用量统计

采用 **本地授权 + 用户自带 API Key（BYOK）** 模式：搜索与 AI 的 Key 由客户自己填在自己的 `.env`，软件通过 Ed25519 离线签名的 License 控制使用权限；所有用量写入本地 SQLite，可随时导出报告。

### 客户如何激活

1. 打开面板，在左栏「**授权与用量**」点击蓝色机器码（如 `B2B-5649-3531-F3BA-5244`）复制
2. 把机器码发给授权方，获取 `B2BLIC1...` 格式的 License 令牌
3. 点「**激活 License**」，粘贴令牌后点「**激活**」；成功后顶部状态胶囊变为「授权有效 · 剩 N 天」

授权校验覆盖面板「开始挖掘线索」「AI 建议关键词」以及 CLI 入口；线索查看、跟进与导出不受授权状态限制。校验包含：Ed25519 签名、绑定机器码、到期时间、可选轮数上限、系统时间回拨保护。

### 授权方如何签发

私钥只保留在授权方本机 `data/license-private.key`（已 `.gitignore` 排除），公钥 `config/license-public.key` 随软件分发。

```bash
# 首次初始化密钥对（只需一次；--force 会轮换密钥并使旧 License 失效）
npm run license -- init

# 给指定机器签一年期授权
npm run license -- create --customer "Acme Trading" --email "buyer@acme.com" --machine B2B-XXXX-XXXX-XXXX-XXXX --days 365

# 签 500 轮次数包，或不绑定机器的通用授权（--any）
npm run license -- create --customer "Acme" --run-limit 500 --machine B2B-XXXX-XXXX-XXXX-XXXX
npm run license -- create --customer "演示授权" --days 30 --any

# 本机直接激活 / 查看状态与用量 / 导出用量报告
npm run license -- install "<B2BLIC1...>"
npm run license -- status
npm run license -- report --days 30 --output usage.csv
```

> 注意：本地授权属于**离线校验**，能防篡改令牌、防过期与跨机复用，但无法阻止拿到源码的人自行改代码绕过。如需按量强控额度、云计费与防绕过，需要把上游 API Key 与记账迁到云端网关。

### 用量统计

SQLite 新增 `usage_events` 表，按真实发生记录：`run`（挖掘轮数）、`serp`（SERP 调用，区分 Serper / SerpApi）、`ai`（DeepSeek 调用与输入/输出 token）、`keyword`（关键词生成）、`export`（CSV 导出行数）；**缓存命中不产生付费事件**，并记录 `cacheSaved`（缓存节省次数）。

- 面板「授权与用量」实时显示挖掘轮数、SERP 调用、AI 调用与按公开单价估算的成本
- 点「**下载用量报告**」导出近 30 天明细 CSV（时间、类型、服务商、数量、Token、缓存节省、明细）
- 接口：`GET /api/license`、`POST /api/license/activate`、`GET /api/usage?days=30`、`GET /api/usage/report?days=30`
- 成本估算单价可在 `.env` 用 `SERP_UNIT_COST_USD`、`DEEPSEEK_INPUT_COST_PER_MTOK_USD`、`DEEPSEEK_OUTPUT_COST_PER_MTOK_USD` 调整

---

## 8. 目录结构

```text
ui/index.html                 可视化面板（前端）
server/ui-server.js           本地 Web 服务与 SSE 实时日志
server/lead-store.js          SQLite 线索库读写（leads / categories / meta）
server/license.js             Ed25519 离线授权校验与机器指纹
server/usage-store.js         SQLite 用量事件与统计报告
scripts/license-tool.js       授权方签发 / 激活 / 用量查询工具
src/index.ts                  CLI 入口
src/workflows/hunting.ts      挖掘主流程
src/skills/search/google.ts   Serper / SerpApi 适配与额度回退
src/skills/ai/               规则预筛、DeepSeek 评分、AI 关键词建议
src/skills/extractors/        邮箱/电话/WhatsApp 清洗
src/skills/email/             开发信生成
src/core/                     缓存、并发、Google 参数、产品资料
config/google-countries.json  41 国 gl ↔ 市场名映射
config/license-public.key     授权公钥（随软件分发）
data/leads.sqlite             本地线索库与用量事件（不入库）
data/license-private.key      授权方私钥（仅签发端，绝不入库）
data/cache/                   本地缓存（不入库）
```

---

## 9. 常见问题

**Q：Serper 注册收不到手机验证码？**  
A：用邮箱注册即可，不需要手机验证；注册后在控制台复制 API Key 填入 `.env`。

**Q：面板打不开或 3456 端口被占用？**  
A：启动前设置 `PORT=3457 npm run ui`（Windows PowerShell：`$env:PORT=3457; npm run ui`），然后访问对应端口。

**Q：线索和缓存存在哪里？怎么备份？**  
A：线索在 `data/leads.sqlite`，缓存和日志在 `data/cache/`、`logs/`，均不纳入 Git。备份时直接复制 `data/leads.sqlite` 即可（建议先停止面板）。

**Q：AI 关键词为什么默认只显示一条？**  
A：为保持面板简洁，默认展示首条推荐，点其右侧「展开全部」查看其余 11 条与分类筛选；点任一条即可填入 `q`。

**Q：改了产品资料但评分/开发信没跟上？**  
A：确认已点「保存产品资料」并看到「✓ 已保存到 SQLite」提示；保存后新运行即按新产品执行。

**Q：更换电脑或重装系统后 License 失效？**  
A：机器码由硬件特征与本地标识生成，换机后会变化；把新机器码发给授权方重新签发即可。

**Q：用量报告里的估算成本准吗？**  
A：按可配置价目（默认 Serper $0.001/次、DeepSeek flash 入 $0.15/百万 token、出 $0.6/百万 token）估算，仅作内部核算参考，实际扣费以服务商账单为准。

---

## 致谢与许可

原始项目来自 [Tommy-old/b2b-buyer-discovery](https://github.com/Tommy-old/b2b-buyer-discovery)，本仓库为本地可视化与客户跟进方向的改造版本。MIT License — 详见 [LICENSE](LICENSE)。

使用搜索与 AI API 时请遵守各服务商的条款与配额限制，仅用于合规的 B2B 客户开发。
