# B2B Buyer Discovery 开发清单（第一批）

> 目标：把「搜到线索」升级为「能直接用于开发客户的线索」。
> 范围：① 开发信接入主流程 ② 联系方式提取准确率 ③ 线索状态管理。
> 全部改动保持原有 CLI（`npm run hunt`）与面板（`npm run ui`）兼容。

---

## 一、开发信生成并接入主流程

**问题**：`composer.ts` / `sender.ts` 从未被主流程调用，CSV 无开发信列；模板写死 `Linda`、`MINA SC`、PE600×900 / Symons 库存，换产品或公司不可用。

- [x] **1.1 配置和发件人资料可配置化**
  - 文件：`.env`、`.env.example`
  - 新增 `SELLER_COMPANY`（公司名）、`SELLER_NAME`（联系人）、`SELLER_PRODUCTS`（主营 products / 库存，支持分号分隔多条）、`SELLER_ADVANTAGES`（优势，如交期/认证/售后）、`SELLER_WHATSAPP`、`SELLER_WEBSITE`
  - 保留 `MAIL_*` 与 `SMTP_*` 原变量，不破坏现有配置

- [x] **1.2 开发信生成器改造为 AI 个性化生成**
  - 文件：`src/skills/email/composer.ts`
  - 移除硬编码公司名、库存、人名；全部从 `process.env.SELLER_*` 读取
  - 新增 `composeEmailWithAI(ctx, toEmail)`：调用 DeepSeek（`deepseek-flash`，thinking disabled，JSON 模式）按「客户公司 + 意向原因 + 设备需求 + 目标市场 + 卖家资料」生成西语/英语主题与正文
  - 保留模板降级 `composeEmail()`：AI 失败时仍可产出可读草稿，不留占位符

- [x] **1.3 主流程为高意向线索生成开发信**
  - 文件：`src/types.ts`、`src/workflows/hunting.ts`
  - `TradeLead` 增加可选 `emailDraft?: { subject: string; bodyText: string; language: 'es' | 'en' }`
  - 在联系方式补全之后、存库之前，为达到 `MAIL_MIN_SCORE`（默认 7）的线索生成开发信，失败不阻断主流程

- [x] **1.4 数据结构、CSV 与面板展示**
  - 文件：`src/skills/db/leads-db.ts`、`src/skills/export/csv.ts`、`server/ui-server.js`、`ui/index.html`
  - `LeadRecord` 增加 `emailSubject` / `emailBody` / `emailLanguage`
  - CSV 增加「开发信主题」「开发信预览」两列（注意 Excel BOM 保持）
  - `/api/leads` 返回开发信字段；面板详情区展示完整开发信，支持「复制」按钮

- [x] **1.5 验收**
  - `npx tsc --noEmit` 通过
  - 运行 `npm run hunt` 后，CSV 中 7 分以上线索带有与客户需求匹配的西/英开发信
  - 面板线索详情能看到并复制开发信，且不含写死的 `MINA SC` / `Linda` 字样

---

## 二、联系方式提取与页面抓取准确率

**问题**：正则把日期/编号当电话、WhatsApp 未清洗、公司名截出碎片；只抓首页前 2000 字符，Contact 页邮箱基本拿不到；补全环节混入 `webmaster@` 等通用无关邮箱。

- [x] **2.1 邮箱清洗与黑名单**
  - 文件：`src/skills/extractors/contact.ts`
  - 过滤通用/无业务价值前缀：`webmaster`、`noreply`、`no-reply`、`admin@`、`postmaster`、`abuse@`、`support@` 等
  - 过滤图片文件名误匹配与占位域名（`example.com`、`sentry.io`、`wixpress.com`、`googleapis.com` 等）
  - 保留公司域名邮箱优先排序

- [x] **2.2 电话与 WhatsApp 规范化**
  - 文件：`src/skills/extractors/contact.ts`
  - 电话正则排除日期/年份/纯编号形态，要求含国家码 `+` 或合理分隔格式，纯数字长度 8–15 位
  - WhatsApp 提取出纯 `+国家码+号码`，并生成 `https://wa.me/<digits>` 可用直链
  - 去重：同一号码不同分隔符视为同一个

- [x] **2.3 公司名提取改进**
  - 文件：`src/skills/extractors/contact.ts`
  - 优先采用 AI 给出的 `score.companyName`；正则提取时排除通用词开头（company/corp/ltd 单独成词）和过长碎片
  - `detectCountry` 以搜索市场作为可信基线，避免西语文本把秘鲁线索误判成哥伦比亚

- [x] **2.4 抓取深度提升**
  - 文件：`src/workflows/hunting.ts`
  - 正文保留上限由 2000 提升到 8000 字符
  - 从首页链接中识别 `contact` / `contacto` / `about` / `nosotros` 等页面并跟抓 1–2 页，合并文本再提取联系方式
  - 保持抓取超时与失败静默，不拖垮整体流程

- [x] **2.5 二次补全过滤**
  - 文件：`src/workflows/hunting.ts`
  - 补全结果同样经过黑名单与公司域名相关性过滤；不把无关机构邮箱并入线索
  - 仅当补全邮箱与线索域名一致，或来自该公司明确联系页面时合并

- [x] **2.6 验收**
  - `npx tsc --noEmit` 通过
  - 随机抽查 5 条线索：不再出现 `webmaster@`、日期型"电话"、无法点击的 WhatsApp
  - 面板「有联系方式」筛选中的邮箱/WhatsApp 与来源公司一致

---

## 三、线索状态管理与跟进记录

**问题**：`leads-db.ts` 有 `status: 'new'` 但从未更新；无法区分已联系/已回复/报价中/无效，也没有备注与跟进时间。

- [x] **3.1 数据库状态与备注接口**
  - 文件：`src/skills/db/leads-db.ts`
  - 定义状态枚举：`new`（新线索）、`contacted`（已联系）、`replied`（已回复）、`quoted`（报价中）、`invalid`（无效）
  - 新增 `updateLeadStatus(id, status)`、`updateLeadNote(id, note)`，写入 `statusUpdatedAt` / `note`
  - `upsertLead` 重复命中时保留已有状态与备注，不覆盖人工记录

- [x] **3.2 服务端接口**
  - 文件：`server/ui-server.js`
  - `GET /api/leads` 返回 `status` / `note` / `statusUpdatedAt` 与按状态统计
  - 新增 `POST /api/leads/status`（body: `{ id, status }`）与 `POST /api/leads/note`（body: `{ id, note }`），校验状态白名单

- [x] **3.3 面板交互**
  - 文件：`ui/index.html`
  - 线索表新增「状态」列（下拉切换，颜色区分）和「备注」入口（点击编辑并保存）
  - 顶部筛选增加状态标签，统计卡增加「已跟进」数
  - 状态更新后立即持久化，刷新页面不丢失

- [x] **3.4 验收**
  - `npx tsc --noEmit` 通过
  - 在面板把一条线索改为「已联系」并写备注 → 刷新页面仍保留
  - 重跑一次 `npm run hunt` 命中同一条线索 → 状态和备注不被覆盖

---

## 执行顺序与统一验收

1. 二（数据质量）→ 一（开发信）→ 三（状态管理），保证开发信基于干净的联系方式与客户需求生成
2. 统一验证：
   - `npx tsc --noEmit`
   - `npm run hunt -- --keyword "jaw crusher RFQ mining company procurement" --market Peru --score 3`
   - 面板 `http://127.0.0.1:3456` 端到端跑一轮，检查 CSV、开发信、状态与备注
3. 不改动：搜索 API 适配（Serper / SerpApi）、DeepSeek 模型配置、现有 CLI 参数与 `.env` 已有键名

---

## 执行记录（2026-12-30 已完成）

- `npx tsc --noEmit` 通过
- 联系方式单测：`help@sec.gov` / `webmaster@unicef.org` / 日期串均被剔除，WhatsApp 规范化为 `+51987654321`
- 实跑生成 3 封西语个性化开发信（按颚板招标规格、移动破碎站需求、Pilot Mountain Tungsten 项目定制），写入 CSV 末尾两列与线索库，无写死 `MINA SC` / `Linda`
- 面板状态/备注接口验证：改为「已联系」并写入备注 → 刷新持久化；重跑 `npm run hunt` 命中同一线索后状态与备注保持不变
- 面板已在 `http://127.0.0.1:3456` 运行，`npm run ui` 可随时重新启动

> 使用提示：请在 `D:/b2bhuoke/.env` 的 `SELLER_COMPANY` / `SELLER_NAME` / `SELLER_PRODUCTS` / `SELLER_ADVANTAGES` 中填入你自己的真实公司资料，AI 生成开发信会自动引用；留空时不会编造型号或库存。

---

# 开发清单（第二批）：并发化 + 本地缓存、行业配置化

> 目标：把一轮运行从 3–5 分钟压缩到十几秒，并让工具从「只能挖矿机」变成可切换行业的通用获客工具。
> 兼容：原有 CLI 参数与 `.env` 键名全部保留，新增参数均有默认值。

## 四、并发化 + 本地缓存

- [x] **4.1 并发限流与重试基础设施**
  - 新增 `src/core/concurrency.ts`：`mapWithLimit`（保序并发）、`envConcurrency`、`withRetry`（429/5xx/超时指数退避重试）
  - 各阶段并发度可通过 `.env` 调节：`SEARCH_CONCURRENCY=3`、`FETCH_CONCURRENCY=6`、`AI_CONCURRENCY=4`、`ENRICH_CONCURRENCY=3`、`EMAIL_CONCURRENCY=3`

- [x] **4.2 全链路并发执行**
  - `src/workflows/hunting.ts`：关键词×市场搜索、页面跟抓（首页 + Contact/About 页并行）、联系方式补全搜索、开发信生成全部并发化；每阶段保留可配置节流间隔
  - `src/skills/ai/scorer.ts`：规则引擎先本地预筛，AI 精评并发执行且保持原有结果排序
  - `src/skills/search/google.ts`：同一公司的两条补全查询并行发起，去掉原有 800ms 串行等待

- [x] **4.3 本地文件缓存**
  - 新增 `src/core/cache.ts`：命名空间 `search` / `page` / `score` / `email`，SHA-256 键、原子写、TTL（默认 24h）、失败不阻断主流程
  - 仅缓存有效结果（非空搜索结果、非空页面、AI 评分 > 0、成功生成的开发信），不缓存失败与降级结果
  - 运行结束打印命中统计：`Cache: X hit(s), Y miss(es), Z written`

- [x] **4.4 缓存可视化与清理**
  - `server/ui-server.js`：新增 `GET /api/cache`、`POST /api/cache/clear`（支持按命名空间清理），`/api/config` 返回缓存统计与并发配置
  - `ui/index.html`：左侧底部显示各命名空间缓存项数与 TTL，提供「清空缓存」按钮；运行结束后自动刷新

- [x] **4.5 验收**
  - `npx tsc --noEmit` 通过
  - 矿业关键词首跑 46s（缓存 0 命中），重复跑 9.5s（18 命中），结果一致
  - 化工关键词面板首跑 31s（6 条线索），重复跑 7.4s（32 命中），0 次重复 Serper 搜索扣费

## 五、行业配置化

- [x] **5.1 行业模板文件与加载器**
  - 新增 `config/industries/`：`mining`、`building-materials`、`chemicals`、`electronics`、`agriculture` 五套 JSON 模板，每套含关键词、市场列表、屏蔽域名、通用词、供应商过滤正则、价格询盘正则、AI 行业上下文、产品示例、开发信兜底文案、LinkedIn 检索词、西语市场列表
  - 新增 `src/core/industry.ts`：`listIndustries()` / `loadIndustry(id)`，支持内置行业 ID 或自定义 JSON 文件路径；`INDUSTRY` 环境变量指定当前行业

- [x] **5.2 全链路按行业生效**
  - `src/index.ts`：新增 `--industry` 参数，默认关键词/市场取自当前行业模板；`INDUSTRY_KEYWORDS`（分号分隔）可覆盖默认关键词
  - `src/skills/search/google.ts`：`-site:` 排除列表合并行业自定义屏蔽域名
  - `src/skills/ai/rules.ts`：规则过滤与价格询盘正则改为读取行业模板（同时移除了「distributor 即供应商」的误杀规则，与 AI 评分策略对齐）
  - `src/skills/ai/scorer.ts`：AI 评分 prompt 注入行业上下文与产品示例；评分缓存键包含行业 ID
  - `src/skills/email/composer.ts`：语言判定（西语市场列表）与开发信兜底产品描述按行业切换
  - `src/skills/export/csv.ts`：LinkedIn / Google OSINT 检索链接使用行业关键词；`src/workflows/hunting.ts` 补全过滤使用行业通用词表

- [x] **5.3 面板行业切换**
  - `server/ui-server.js`：`/api/config` 返回行业列表与当前行业；`/api/run` 接受 `industry` 并校验，通过 `--industry` 传给子进程
  - `ui/index.html`：新增「行业模板」下拉，切换后自动同步示例关键词、目标市场描述与 LinkedIn 检索词；行业列表中的自定义 JSON 也可通过 `.env` 的 `INDUSTRY` 使用

- [x] **5.4 验收**
  - `npx tsc --noEmit` 通过
  - 面板以 `industry=chemicals` 端到端跑通：日志显示 `Industry: chemicals (化工原料 / 化工设备)`，导出 6 条线索
  - 化工 CSV 中 LinkedIn 链接使用 `chemical procurement`，开发信主题与产品匹配均为化工语境（如 `Sourcing support for EVA-Excelsior's chemical raw material procurement`），无矿业写死文案
  - 无效行业名与非法缓存命名空间均返回 400 校验错误

## 新增配置项速查（`.env`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `INDUSTRY` | `mining` | 行业模板 ID（`config/industries/*.json`）或自定义 JSON 路径 |
| `INDUSTRY_KEYWORDS` | 空 | 自定义默认关键词，分号分隔；留空用行业模板前 5 个 |
| `SEARCH_CONCURRENCY` | `3` | 搜索并发数 |
| `FETCH_CONCURRENCY` | `6` | 页面抓取并发数 |
| `AI_CONCURRENCY` | `4` | DeepSeek 评分并发数 |
| `ENRICH_CONCURRENCY` | `3` | 联系方式补全并发数 |
| `EMAIL_CONCURRENCY` | `3` | 开发信生成并发数 |
| `FETCH_DELAY_MS` / `AI_DELAY_MS` / `ENRICH_DELAY_MS` / `EMAIL_DELAY_MS` | `150/200/300/150` | 各阶段单任务节流间隔（毫秒） |
| `CACHE_ENABLED` | `true` | 设为 `false` 可临时禁用本地缓存 |
| `CACHE_TTL_HOURS` | `24` | 缓存有效期（小时），设为 `0` 等同于禁用写入 |

> 新增自定义行业：复制 `config/industries/mining.json` 改成你的行业名与关键词，然后在面板下拉（或 `.env` 的 `INDUSTRY`）选中即可，无需改代码。

---

# 开发清单（第三批）：SQLite 轻量化数据库 + 删除与归类

> 目标：把线索从 JSON 文件迁移到 SQLite 本地数据库，并让任意筛选列表都能删除、归类与批量管理。
> 兼容：首次启动自动把 `data/leads.db.json` 导入 `data/leads.sqlite`（原 JSON 保留作备份）；CLI 与面板共用同一数据库。

## 六、SQLite 存储与数据迁移

- [x] **6.1 零依赖 SQLite 存储层**
  - 新增 `server/lead-store.js`：使用 Node 22 内置 `node:sqlite`（`DatabaseSync`），无需安装原生模块
  - 表结构：`leads`（含线索全字段 + `category` 分类、`tags` 标签）、`categories`（自定义分类）、`meta`（迁移标记与更新时间），建立 status / category / aiScore 索引，WAL 模式
  - `package.json` 脚本加 `--disable-warning=ExperimentalWarning`，启动无实验特性告警

- [x] **6.2 旧数据无损迁移**
  - 首次运行自动读取 `data/leads.db.json` 导入 SQLite，仅执行一次（`meta.migratedFromJson` 标记）；原 JSON 文件保持不变可作回滚备份
  - `src/skills/db/leads-db.ts` 改为类型化封装，保留全部原导出函数并新增 `updateLeadCategory`、`addLeadTag`、`removeLeadTag`、`bulkUpdateLeads`、`deleteLead`、`deleteLeads`、`listCategories`、`addCategory`、`deleteCategory`
  - `upsertLead` 重跑命中时保留人工 `status` / `note` / `category` / `tags` / `firstSeen` 与 `seenCount`

- [x] **6.3 验收**
  - 22 条旧线索全部导入 SQLite，人工设置的「已联系」状态与备注完整保留
  - CLI 重跑写入 SQLite，人工分类/状态/备注未被覆盖

## 七、列表删除与归类操作

- [x] **7.1 分类管理接口**
  - `server/ui-server.js` 改用 SQLite；新增 `GET /api/categories`、`POST /api/categories`（新增分类）、`DELETE /api/categories`（删除分类并把其线索移回「未分类」）
  - 内置分类：`未分类`、`重点客户`、`招标项目`、`经销商`、`待报价`、`已归档`；可自由新增自定义分类

- [x] **7.2 单条与批量操作接口**
  - `POST /api/leads/category`（单条归类）、`POST /api/leads/delete`（单条/多条删除）、`POST /api/leads/bulk`（批量 `category` / `status` / `delete`），均做白名单与数量校验
  - `/api/leads` 返回 `categories` 与 `stats.byCategory`；请求体上限调高以支持批量 ID

- [x] **7.3 面板交互（所有筛选视图通用）**
  - 分类标签栏：显示每个分类及线索数，点击即筛选，支持新增与删除自定义分类（删除前确认）
  - 线索表新增复选框列与「归类」下拉列；每行「操作」列增加「删除」按钮（二次确认）
  - 勾选线索后出现批量操作条：批量归类、批量改状态、批量删除、取消选择；表头复选框支持全选当前筛选结果

- [x] **7.4 验收**
  - 新增/删除分类、单条归类、批量归类、批量改状态、批量删除、单条删除全部通过接口验证
  - 分类删除返回的回退线索数准确；非法分类/非法批量动作返回 400
  - `node --check server/ui-server.js`、前端 JS 语法与元素 ID 检查通过

> 使用提示：分类是独立于「跟进状态」的归档维度，可在任意列表（全部/高意向/有联系方式/价格询盘/状态筛选/分类筛选）里直接改归类或删除；删除不可恢复，重要线索建议先归类备份或导出 CSV。

## 第四批：待跟进队列 + Google 标准 URL 参数

- [x] **8.1 待跟进视图与归档移出**
  - 默认「待跟进」标签只显示 `status=new` 且非「已归档」分类的线索；归类为「已归档」或标记已联系/已回复/报价中/无效后自动移出
  - 新增「已跟进」「已归档」「全部记录」入口；每行提供「✓ 标为已联系」快捷按钮；统计卡与分类计数按待跟进口径同步
  - 内置「已归档」分类受保护不可删除，归档线索可在「已归档」视图改回其他分类恢复

- [x] **8.2 Google 标准搜索参数（q / gl / hl / num）**
  - 新增 `src/core/google-params.ts`：标准 URL 解析/拼装、国家名→ISO 码映射、gl→hl 默认语言、参数校验
  - 面板左侧提供 `gl`（31 个国家/auto）、`hl`（15 种语言/auto）、`num`（10/20/30/50/100）下拉、实时标准 URL 预览，以及粘贴 Google 搜索 URL 一键解析填充
  - `src/index.ts` 支持 `--gl`、`--hl`、`--num`、`--url`；`/api/run` 透传并校验；`.env` 支持 `GOOGLE_GL` / `GOOGLE_HL` / `GOOGLE_NUM`
  - 指定 `gl` 即标准 URL 模式：q 原样搜索，不追加市场词与 `-site:` 排除；Serper 在 `num>10` 时跳过 `-site:`，由本地屏蔽域名过滤兜底

- [x] **8.3 验收**
  - 面板以 `q=power bank&gl=DE&hl=en&num=10` 端到端跑通，日志确认 `mode=google-url`、导出 1 条线索；`num=20` 真实请求未报 400
  - 非法 `gl`/`hl`/`url` 均返回 400；URL 解析填充与预览模拟通过；`npx tsc --noEmit`、前后端语法与元素 ID 检查通过

## 第五批：gl 作为唯一目标市场入口

- [x] **9.1 移除冗余的目标市场输入框**
  - `ui/index.html` 删除「目标市场（逗号分隔）」输入框与提示；「gl」下拉更名为「gl · 目标国家」，直接决定目标市场
  - 切换行业模板时自动按行业默认市场选中对应 gl（如矿业 PE、化工 IN、电子 VN）；粘贴 Google URL 解析后同步回填 gl 并刷新提示
  - 实时标准 URL 预览下方显示 gl 推导出的市场名（如 `gl=DE 即目标市场：Germany（德国）`）

- [x] **9.2 服务端与核心层统一由 gl 推导市场**
  - 新增共享国家表 `config/google-countries.json`（41 个国家，含中文名与英文市场名），面板服务端与 `src/core/google-params.ts` 共用
  - `/api/run` 由 `gl` 推导 `markets`（如 `DE → Germany`），不再依赖面板传 markets；兼容旧调用方传 `markets` 作为无 gl 时的回退
  - `src/core/google-params.ts` 的 `marketNameForCode` 返回英文市场名，使西语开发信判定、国家识别与 CSV 标签保持一致；`src/index.ts` 在 `--gl` 模式下同步推导 markets

- [x] **9.3 验收**
  - 仅传 `gl=DE`（不传 markets）经面板端到端跑通：`config.markets=["Germany"]`、日志确认 `mode=google-url`、导出 CSV
  - DOM 模拟验证行业切换自动设 gl、URL 解析回填、提交载荷不含 markets；`npx tsc --noEmit`、服务端语法与前端元素 ID 检查通过

> 使用提示：面板中只需设定 `gl`（目标国家）、`hl`（界面语言）、`num`（结果条数），目标市场由 `gl` 唯一决定；命令行仍保留 `--market` 以兼容无 `gl` 的多市场批量用法。

## 后续迭代变更（2026-12-31）

- 面板已移除「解析 URL」「目标市场」「行业模板」输入框，并整体调大字号；改为「我们销售的产品 → AI 建议关键词 → q / gl / hl / num → 挖掘」的产品驱动流程。
- 挖掘默认只写入 SQLite，不再自动生成 CSV；面板工具栏可按「当前列表 / 全部线索 / 仅已勾选」按需导出含状态、分类、备注与开发信的 CSV。
- 新增 AI 关键词建议：支持中文输入销售产品，可单独设置「建议输出语言」（默认英文，可选西/葡/德/法/中等多种语言或按 gl/hl 自动）；生成「买家自述型网页」搜索词，分贸易商/进口商自述（主力）、明确采购/招标文书、终端选型三桶，并标注预期召回页面类型；产品资料与对应的关键词建议一起保存到本地 SQLite（`meta` 表，按「产品组合 + 输出语言」留存，选择已存产品时自动带出上次生成结果，无需重新生成），同时用于评分与开发信，`.env` 的 `SELLER_PRODUCTS` 仅作首次回退。
- 内部仍保留通用供应商剔除规则与默认评分底座（无需在界面选择行业）；`config/industries/*.json` 与 CLI `--industry` 仅作向后兼容保留。

## 第六批：每轮 SERP 额度精简 + AI 接管后期判断

- [x] **10.1 取消逐条 SERP 补全，每轮降至 1 次**
  - `src/workflows/hunting.ts` 默认关闭「按公司名二次搜索补全联系方式」（`CONTACT_ENRICH_LIMIT=0`），每轮 Google SERP 消耗从 `1 + 2×入选线索数` 降至 `1` 次（缓存命中则 0 次）
  - `src/skills/search/google.ts` 的 `searchCompanyContact` 改为每次仅 1 次定向查询；仅当显式设置 `CONTACT_ENRICH_LIMIT=1..10` 时，为评分达标且完全无联系方式的前 N 条补查，每条最多 1 次
  - 抓取前新增标题+摘要规则预筛，减少无谓网页抓取与 AI 输入噪音

- [x] **10.2 后期判断交给 AI（不增加 AI 调用次数）**
  - `src/skills/ai/scorer.ts` 在同一轮 DeepSeek 评分中顺带复核页面候选联系方式（emails/phones/whatsapp），仅从候选集中挑选确实属于该买家的真实项；`hunting.ts` 用交集策略杜绝 AI 编造，AI 无输出时回退保留候选
  - 评分文本前 1200 字符 + 候选联系方式纳入缓存键（score v2），AI 判断结果与评分一起缓存

- [x] **10.3 额度可见、缓存延长与自动回退**
  - `src/core/cache.ts` 新增 `recordSerpCall/getSerpUsage`，按实际发往 SERP 提供商的次数计数（含重试），每轮日志输出 `SERP quota used this run: N call(s)`；缓存 TTL 默认 24h→72h
  - `src/skills/search/google.ts` 对 429/403/额度提示不再无脑重试，若配置 `SERPAPI_KEY` 则本轮自动切换 SerpApi 并在进程内记住降级状态
  - `server/ui-server.js` 透传 `serpCalls` 至完成事件与 `/api/config.quota`；面板状态栏显示「每轮 SERP ≤ 1 次 · AI 复核联系方式」，完成后显示本轮实际消耗

- [x] **10.4 验收**
  - `npx tsc --noEmit`、`node --check server/ui-server.js`、前端脚本与元素 ID 检查通过
  - 缓存命中复跑 `power bank / gl=DE`：`SERP quota used this run: 0 call(s)`、exitCode 0
  - 新词 `LED bulb importer distributor / gl=PE` 产出 6 条合格线索：`SERP quota used this run: 1 call(s)`（旧逻辑需 13 次，节省约 92%），AI 评分与联系方式复核正常；测试线索已清理
  - `CONTACT_ENRICH_LIMIT=1` 可选补全路径验证上限生效；面板已重启至 http://127.0.0.1:3456

> 使用提示：Serper 免费 2500 次额度在每轮 1 次消耗的口径下约可跑 2500 轮；重复查询命中 72h 缓存不扣额度。当前 `.env` 仅配置 Serper，如需额度耗尽自动续跑，可补充 `SERPAPI_KEY`。

---

## 第十一批：A 模式本地授权 + 用量统计

- [x] **11.1 License 签发与离线校验（Ed25519）**
  - `config/license-public.key` 随软件分发，`data/license-private.key` 仅授权方保管（`.gitignore` 已排除 `data/` 与 `*.private.key`）
  - `server/license.js`：硬件特征 + `data/.machine-id` 生成机器码 `B2B-XXXX-XXXX-XXXX-XXXX`；`B2BLIC1.<payload>.<sig>` 令牌验签；支持绑定机器 / `--any`、到期、轮数上限、系统时间回拨保护
  - `scripts/license-tool.js`（`npm run license`）：`init / create / install / status / usage / report`
- [x] **11.2 SQLite 用量事件与报告**
  - `server/usage-store.js` 新增 `usage_events` 表，记录 `run / serp / ai / keyword / export`，含 token 数、缓存节省、成本估算与 CSV 报告
  - 埋点：`src/core/cache.ts`（SERP）、`src/skills/ai/scorer.ts`、`keyword-suggest.ts`、`composer.ts`（DeepSeek token）、`src/index.ts`（挖掘轮次）、`server/ui-server.js`（CSV 导出）
- [x] **11.3 面板与 CLI 接入**
  - 面板状态栏新增授权胶囊，左栏新增「授权与用量」卡片（机器码一键复制、激活表单、四项用量指标、用量报告下载）
  - `/api/config`、`/api/license`、`/api/license/activate`、`/api/usage`、`/api/usage/report`；`/api/run` 与 `/api/keyword-suggest` 未授权返回 402；CLI 入口同样校验并友好报错
  - `.env` / `.env.example` 新增 `LICENSE_REQUIRED=true` 与成本单价配置；README 增加第 7 节授权签发与用量说明
- [x] **11.4 验收**
  - `npx tsc --noEmit`、服务端与前端语法检查通过；本机已签发并激活一年期授权
  - 错误机器码 / 篡改签名 / 过期授权 / 轮数上限均被拦截（402 或 400），恢复授权后正常
  - 缓存命中复跑记录 `run=1, serp=0, ai=2`（token 1811），`/api/usage/report` CSV 明细正确；面板 HTTP 200

---

## 第十二批：移除授权校验，保留免费使用与用量估算

- [x] **12.1 移除全部 License 代码**
  - 删除 `server/license.js`、`scripts/license-tool.js`、`config/license-public.key`，`package.json` 移除 `license` 脚本
  - `server/ui-server.js` 移除授权网关与 `/api/license`、`/api/license/activate`，`/api/config` 不再返回 license 字段
  - `src/index.ts`、`src/scripts/suggest-keywords.ts` 移除 `assertLicense()`，CLI 与关键词建议直接运行
  - `.env` / `.env.example` 移除 `LICENSE_REQUIRED` 与密钥路径配置，仅保留成本估算单价
- [x] **12.2 面板改为纯用量卡片**
  - `ui/index.html` 移除授权胶囊、机器码复制与令牌激活表单；「用量与成本估算 · 近 30 天」展示挖掘轮数、SERP 调用、AI 调用、估算成本与 CSV 报告下载
- [x] **12.3 保留用量统计并验收**
  - `server/usage-store.js` 的 `usage_events` 与埋点不变；`/api/usage`、`/api/usage/report` 正常
  - `npx tsc --noEmit`、服务端与前端语法检查通过；`/api/license` 返回 404，`/api/keyword-suggest` 无授权拦截正常返回，面板 HTTP 200；README 第 7 节同步

---

## 第十三批：提升联系方式提取率（不增加默认 SERP 消耗）

- [x] **13.1 联系人正则增强**（`src/skills/extractors/contact.ts`）
  - 解码 HTML 实体，还原 `(at)` / `[at]` / `[dot]` / `&#64;` 混淆邮箱
  - 电话正则支持 `+ 49 (0) 821/ 2594548` 这类含国家码、`(0)` 长途前缀与斜杠分隔的国际格式，并去除 E.164 长途 0
- [x] **13.2 页面抓取与复核兜底**（`src/workflows/hunting.ts`、`src/skills/ai/scorer.ts`）
  - 改用常规浏览器请求头，联系页链接上限 2→3 并覆盖 `kontakt / contatti / impressum`
  - 首页无候选联系方式时直连探测 `/contact`、`/contact-us`、`/kontakt`（零 SERP 消耗，可 `CONTACT_PATH_PROBE=false` 关闭）
  - AI 复核改为按类别独立兜底，避免 AI 漏报某一类导致已确认邮箱/电话被交集误删；日志新增 `Page extraction: X/Y fetched, Z with candidate contacts` 与抓取失败原因
- [x] **13.3 验收**
  - 页面缓存对比：邮箱命中 17→18、电话 29→31，DEL-KO 的 `kundenservice(at)del-ko.de` 与 `+498212594548` 可正常提取
  - 缓存查询复跑：4/8 页面抓到正文且均有候选联系方式，SERP 0 次；开启 `CONTACT_ENRICH_LIMIT=2` 后额外补回被 403 拦截站点的 `cde@azenn-connect.fr`，SERP 1 次
  - `npx tsc --noEmit` 与服务端语法通过，测试线索已清理，README 第 4 节与 `.env.example` 同步
