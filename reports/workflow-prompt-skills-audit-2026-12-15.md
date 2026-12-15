# 工作流提示词 / 系统指令 / Skills 优化审查报告

- 审查对象：`qz-backend`（`/workspace/qz-backend-yukkvod1`）、`qz-web`（`/workspace/qz-web-pbzoez8n`）
- 审查范围：全部「AI 工作流」相关的提示词模板、系统指令、技能（skills）定义
- 审查方式：静态阅读 + 字符/重复度统计（`grep`/`python`），**未修改任何代码**
- 审查日期：2026-12-15
- 说明：本文所有 token 数字均为**估算**（口径见附录 A），字符数均为实测

---

## 0. 结论摘要

### 0.1 系统现状（一句话）

提示词体系已经具备比较完整的**工程化骨架**（提示词资产库 + 版本 + 审计、输出契约校验、权威数据回写、防占位三层防线、工作流引擎 + 配额闸门），但**提示词内容本身仍处于"多副本、多来源、口头约束"阶段**：同一份规则平均有 2~4 份副本，同一语义在 3 个不同层（模式 / 工作流节点 / 服务层追加行）以互相冲突的措辞重复，JSON 输出结构用"说明文字"当示例值，因此不得不用一层层运行时补丁去救。

### 0.2 Top 8 问题（按投入产出比排序）

| 编号 | 问题 | 主要影响 | 预期收益（估算） |
|---|---|---|---|
| I-01 | JSON 示例骨架用中文说明文字当字段值（"综合评估（白话，先结论）"），模型原样复刻 | 幻觉/准确性 | 从根上减少占位复刻，可逐步下线 3 层防御中的 1~2 层 |
| I-02 | 同一份"股票测评"系统提示词存在 3 份脚本副本（约 3.9K 字/份），已出现字段分叉 | 稳定性/token | 消除 3 向漂移，单处修改生效 |
| I-03 | 聊天意图提示词在仓库里有 3 代（275/637/838 字）且语义不同（`dot_ask` 只在新版） | 准确性/稳定性 | 消除"改旧版无效"的运维事故 |
| I-04 | 技能注入与提示词自相矛盾：「严格遵循 mx-data 技能」vs「本环境无法执行 mx-data」 | 幻觉/稳定性 | 消除工具调用式输出，JSON 解析失败率下降 |
| I-05 | 技能注入无 `enabled`/`deletedAt` 过滤、无长度上限、multi_agent 下完全失效 | token/准确性 | 单次调用可省 2~12K 字符；堵住"停用仍生效" |
| I-06 | 枚举约束在模式提示词与工作流追加行里冲突（「关注/观望/不建议」vs「建议购入/观望/不购入」vs「继续持有/减仓/卖出」） | 准确性 | 删除"违规视为未分析"这类兜底措辞 |
| I-07 | 多 Agent 汇总摘要按块头白名单裁剪，漏掉【权威融资融券快照】等块，且 6000 字符硬截断 | 幻觉/准确性 | 堵住"汇总步无据可依→编造/输出 null" |
| I-08 | 单 Agent 链路无 JSON 修复重试，多 Agent 链路有；`expectsJson` 靠正则嗅探 "json" 字样 | 稳定性 | 统一解析失败处理，减少"输出无法解析"整批失败 |

### 0.3 最值得先做的 3 件事

1. **把 JSON 骨架改成"字段:类型/可空 + 一句极短释义"的形式**（I-01），并同步收紧 `isPlaceholderText` 的判定（I-13）——这是所有占位类问题的根因。
2. **给技能注入加三道闸**（`enabled`+`deletedAt` 过滤、按场景跳过、长度上限/manifest 化，I-05），并把"禁止工具调用"从提示词搬到请求参数（I-04）。
3. **把已存在的提示词资产库真正用起来**（I-09）：先迁 3 条高频链路（逐股复盘、股票测评、聊天意图），用 `promptAssetKey` + 版本钉住，形成"单一事实源"。

---

## 1. 覆盖范围盘点

### 1.1 盘点方法

1. 枚举两个仓库中所有 `.sql` / `.ts` / `.mjs` / `.vue` 文件，按关键词（`prompt`、`systemPrompt`、`system_prompt`、`你是`、`只输出`、`【`）定位提示词文本；
2. 以 `ai_workflows` / `ai_prompt_assets` / `ai_modes` / `ai_skills` 四张表为锚点，反查每个工作流的提示词来源；
3. 对长提示词做字符数实测与重复度比对（同一字符串在几处出现）。

### 1.2 qz-web（前端）结论：**没有提示词模板，也没有 skills 定义**

逐项确认结果：

| 检查项 | 结果 | 证据 |
|---|---|---|
| 硬编码提示词 / 系统指令 | 无。`grep "帮我分析\|请帮我\|请你\|你是\|角色设定"` 在 `src/` 下 0 命中 | — |
| skills 定义 | 无 | — |
| 提示词相关代码 | 仅**编辑器 UI 与类型**，不含提示词正文 | [useNodeConfigForm.ts](file:///workspace/qz-web-pbzoez8n/src/views/ai/workflow-editor/useNodeConfigForm.ts#L258-L309)（节点系统提示词/提示词资产/注入位置表单）、[AiModeDetail.vue](file:///workspace/qz-web-pbzoez8n/src/views/ai/AiModeDetail.vue#L66-L71)（模式系统提示词调试框）、[ScheduledPlanFormDialog.vue](file:///workspace/qz-web-pbzoez8n/src/views/plans/ScheduledPlanFormDialog.vue#L52-L55)（定时任务自定义提示词模板输入框）、[types/index.ts](file:///workspace/qz-web-pbzoez8n/src/types/index.ts#L1445-L1509)（DTO 类型） |
| `.workflow/` 目录 | 是 **CI 流水线 YAML**，与提示词无关 | [qz-web-typecheck.yml](file:///workspace/qz-web-pbzoez8n/.workflow/qz-web-typecheck.yml#L1-L37) |

> 结论：qz-web 侧无需做提示词优化；但前端**是提示词的配置入口**（模式编辑、节点编辑、定时任务模板），本报告第 2.7 节的"命名/契约耦合"问题会直接通过前端暴露给运营，需要在 UI 加校验。

### 1.3 qz-backend：提示词与技能资产分布（5 类来源）

后端没有统一的 `prompts/` 目录，提示词分散在 **5 个不同层级**，这是所有一致性问题的结构性原因。

#### A 类：运行时装配层（TypeScript 代码拼提示词）

| 文件 | 关键行 | 内容 | 服务的工作流 |
|---|---|---|---|
| [aiMode.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L54-L69) | L54-69 | 防占位规则 `ANTI_PLACEHOLDER_RULE`（392 字，**注入所有模式**） | 全部 `ai_modes` 链路 |
| 同上 | L71-79 / L87-124 | 占位判定 `isPlaceholderText`（≤28 字 + `（白话…）`）、叙述字段清单 | 全部 |
| 同上 | L127-145 | 纠偏重做指令 `buildPlaceholderCorrection` | 全部 |
| 同上 | L147-179 | 净化兜底 `sanitizePlaceholderFields`（命中即置 null） | 全部 |
| 同上 | L196-199 / L997-1013 | 汇总摘要白名单 `SYNTH_DIGEST_KEEP_HEADERS` + 6000 字符上限 | 多角色模式 |
| 同上 | L511-522 | `withAntiPlaceholderRule` + `expectsJson = /json/i.test(systemContent)` | 单角色 |
| 同上 | L1030-1055 | `resolveSkills` / `buildSkillAppendix`（技能正文拼进 system） | 单角色 |
| 同上 | L1473-1489 | `buildMultiAgentNoToolConstraint`（165 字）、`buildSynthCompactConstraint`（733 字） | 多角色 |
| 同上 | L1496-1526 | `mergeRoleViewsFromRoles`（L1519 又实现了一遍占位正则） | 多角色 |
| [review.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2788-L2822) | L2788-2822 | **逐股复盘提示词**（12 字段白名单 + 多来源块拼接） | `review_stock_v1`、`196SeedReviewStockTypeBranch` |
| 同上 | L2271-2285 | **复盘总览提示词**（summary/overallAnalysis/eventReview/suggestions） | `review_overview_v1` |
| [stockEval.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L552-L608) | L552-608 | **股票测评 user 输入**（权威行情/筹码/融资融券块） | `stock_eval_v1`、`chat` |
| 同上 | L1200-1207 | 关注股购入固定任务行（枚举：建议购入/观望/不购入） | `watchlist_purchase_v1` |
| 同上 | L1295-1303 | 渠道商持仓固定任务行（枚举：继续持有/减仓/卖出） | `channel_holding_v1` |
| 同上 | L1400-1505 | 增强三维度上下文（量能/战法/板块热度） | 两条 enhanced 链路 |
| [chat.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/chat.provider.ts#L38-L44) | L38-44 | `CHAT_SYSTEM_RULES`（344 字，"最高优先级"） | 聊天回答 |
| 同上 | L774-789 | messages 组装（数据块 + 用户问题） | 聊天回答 |
| [hotspot.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/hotspot.service.ts#L52-L101) | L52-89 | `PERIOD_REVIEW_JSON_SCHEMA`（周/月复盘输出骨架） | `period_review_v1` |
| 同上 | L92-101 | `STOCK_ANALYSIS_SYSTEM_PROMPT`（逐股点评，允许"非 JSON 兜底"） | `hotspot_query_v1` 逐股 |
| [aiParser.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiParser.provider.ts#L61-L95) | L61-95 | 短信解析系统提示词（含茅台/五粮液示例） | 短信解析 |
| [reviewImageVision.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/reviewImageVision.service.ts#L23-L39) | L23-39 | 券商截图识别（持仓表 / 条件单） | 复盘图片导入 |
| [investmentEventReview.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/investmentEventReview.service.ts#L955-L977) | L955-977 | 事件相关性筛选（`RELATED/NOT_RELATED/UNCERTAIN`） | `investment_event_review_screen_v1` |
| [investmentEventNormalize.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/investmentEventNormalize.ts#L94-L118) | L94-118 | 投资事件核验 v2（evidenceId/historyId 白名单） | `investment_event_v1` |
| [chatOrchestrator.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/chatOrchestrator.service.ts#L1005-L1007) | L1005-1007、L1224、L1242、L1261 | 意图节点输入拼装、会话标的约束、执行结果回填 | `chat_master_v1` |
| [llm.handler.ts](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/llm.handler.ts#L49-L55) | L49-55 | `buildRewindCorrection`（契约失败回退时追加的纠偏指令） | 全部 llm 节点 |
| [scheduledPlanExecutor.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/scheduledPlanExecutor.service.ts#L440) | L440 | 定时盯盘"重要判断规则"行 | `scheduled_ai_watch_v1` |

#### B 类：工作流定义里的内联提示词（SQL seed）

| 文件 | 行 | 内容 | 字符数 |
|---|---|---|---|
| [211SeedChatMasterWorkflow.sql](file:///workspace/qz-backend-yukkvod1/migrations/211SeedChatMasterWorkflow.sql#L91-L98) | L91-98 | `chat_master_v1` 意图提示词（第 1 代），同一串在 4 处出现 | 275 ×4 |
| [212SeedChatAllWorkflows.sql](file:///workspace/qz-backend-yukkvod1/migrations/212SeedChatAllWorkflows.sql#L239-L247) | L239-247 | `chat_master_v1` 意图提示词（第 2 代），同一串在 4 处出现 | 637 ×4 |
| [239SeedChatIntentAgent.sql](file:///workspace/qz-backend-yukkvod1/migrations/239SeedChatIntentAgent.sql#L32-L49) | L36、L43 | `chat_master_v1` v4 改用 `ai_modes` 意图模式，提示词在 INSERT 与 UPDATE 各写一遍 | 838 ×2 |
| [253SeedTechPatternJudgeWorkflow.sql](file:///workspace/qz-backend-yukkvod1/migrations/253SeedTechPatternJudgeWorkflow.sql#L12-L15) | L12-15 | 技术面判读提示词（用 `SET @var` 复用，写法最规范） | ~700 ×1（+派生 config） |

其余 20+ 个 seed 迁移（167/169/170/172/180/182/183/184/185/196/201/209/217/219/220/231/232/234/237/238/257/258）**不含内联提示词文本**，其 llm 节点只声明 `modeFromInput`/`directModel`/`skillIds` 等配置，提示词正文来自 A 类代码或 C 类模式。

#### C 类：`ai_modes` 系统提示词（一次性种子脚本，非迁移）

| 脚本 | 行 | 模式 |
|---|---|---|
| [create-stock-ai-multi-agent-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L15-L176) | L15-176 | 股票AI测评（多角色）——**当前事实上的主提示词**（SYSTEM_PROMPT 3895 字 + 4 个角色稿） |
| [create-type-ai-modes.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-type-ai-modes.mjs#L44-L180) | L44-180 | ETF / 可转债 AI 测评（多角色），与上一份 95% 重复 |
| [create-holding-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-holding-ai-mode.mjs#L14-L95) | L14-95 | 持仓智能分析（单角色，legacy） |
| [create-holding-multi-agent-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-holding-multi-agent-ai-mode.mjs) | 全文 | 持仓多角色 |
| [create-watchlist-purchase-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-watchlist-purchase-ai-mode.mjs#L15-L61) | L15-61 | 关注股购入检查（含"严格遵循 mx-data 技能"） |
| [create-watchlist-purchase-enhanced-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-watchlist-purchase-enhanced-ai-mode.mjs#L17-L70) | L17-70 | 关注股购入检查（多维智库，质量最好的一份） |
| [create-channel-holding-enhanced-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-channel-holding-enhanced-ai-mode.mjs#L23-L58) | L23-58 | 渠道商持仓检查（多维智库） |
| [create-hotspot-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-hotspot-ai-mode.mjs#L14-L44) | L14-44 | 热点风向查询 |
| [create-stock-eval-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-eval-ai-mode.mjs) | 全文 | 股票测评（早期单角色） |
| [create-event-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-event-ai-mode.mjs#L37-L41) | L37-41 | 投资事件解读 |
| [create-weekly-analysis-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-weekly-analysis-ai-mode.mjs) | 全文 | 周分析 |
| [create-etfirst-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-etfirst-ai-mode.mjs) | 全文 | ETF 优先 |
| [patch-all-modes-anti-placeholder.mjs](file:///workspace/qz-backend-yukkvod1/scripts/patch-all-modes-anti-placeholder.mjs) / [patch-multi-agent-placeholder.mjs](file:///workspace/qz-backend-yukkvod1/scripts/patch-multi-agent-placeholder.mjs) / [optimize-multi-agent-mode-prompts.mjs](file:///workspace/qz-backend-yukkvod1/scripts/optimize-multi-agent-mode-prompts.mjs) | 全文 | **事后补丁脚本**：直接改库里的 system_prompt 追加防占位段 |
| [migrations/192RepairWorkflowAiModeConfigs.sql](file:///workspace/qz-backend-yukkvod1/migrations/192RepairWorkflowAiModeConfigs.sql#L9-L30) | L9-30 | 修补工作流缺失的 `*_ai_mode_id` 配置行 |

#### D 类：Skills 定义

| 位置 | 行 | 技能 | 内容来源 |
|---|---|---|---|
| [059CreateAiSkills.sql](file:///workspace/qz-backend-yukkvod1/migrations/059CreateAiSkills.sql#L47-L55) | L47-55 | `qz-planner`、`qz-reference-web`、`qz-reference-backend`、`qz-dev-workflow`、`qz-base-components` | **无 content**（只写元数据），path 指向 `.trae/skills/*` |
| [061AddMxSkills.sql](file:///workspace/qz-backend-yukkvod1/migrations/061AddMxSkills.sql#L10-L21) | L10-21 | 只加 `content` 列 | — |
| [run-mx-skills-migration.mjs](file:///workspace/qz-backend-yukkvod1/scripts/run-mx-skills-migration.mjs#L17-L70) | L17-70 | `mx-data`/`mx-search`/`mx-xuangu`/`mx-zixuan`/`mx-moni`/`mx-poster` | `readFileSync(join(__dirname,'..','..','.trae','skills',key,'SKILL.md'))` —— **仓库外磁盘路径** |
| [239SeedChatIntentAgent.sql](file:///workspace/qz-backend-yukkvod1/migrations/239SeedChatIntentAgent.sql#L15-L22) | L15-22 | `chat-dot-intent`（做T多笔解析） | **正文内联在 SQL**（约 1.1K 字，7 条规则 + 4 个示例） |
| [aiSkills.provider.ts](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiSkills.provider.ts#L8-L15) | L8-15 | 技能版本策略（新建/编辑/回滚均产快照） | — |
| [schema.ts](file:///workspace/qz-backend-yukkvod1/src/db/schema.ts#L1117-L1140) | L1117-1140 | `ai_skills.content`（`mediumtext`，SKILL.md 全文） | — |

> **重要事实**：`scripts/run-mx-skills-migration.mjs` 依赖的 `SKILL.md` 源文件**不在两个仓库内**（`/workspace/.trae/skills` 不存在）。也就是说，6 个运行时技能的正文**没有任何版本控制副本**，只能从生产库导出。

#### E 类：提示词资产库（C-F prompt）——**已建成但完全空置**

- 建表与运行时：[176CreateAiPromptAssets.sql](file:///workspace/qz-backend-yukkvod1/migrations/176CreateAiPromptAssets.sql#L8-L51)、[aiPromptAsset.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/aiPromptAsset.service.ts#L10-L20)（版本不可变、变量校验、`PROMPT_VAR_MISSING` 不静默拼空串）、[llm.handler.ts](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/llm.handler.ts#L86-L109)（`promptAssetKey` 引用 + 版本落 trace）。
- **但**：`grep "INSERT INTO ai_prompt_assets"` 在全部 200+ 迁移中 **0 命中** —— 没有任何提示词资产被 seed。

### 1.4 工作流 → 提示词来源对照（覆盖矩阵）

| 工作流 key | llm 节点数 | 提示词来源 | 备注 |
|---|---|---|---|
| `review_stock_v1` / 类型分支 | 4 / 8 | A：review.provider L2788-2822 | 逐股；`skillIds:[]` 显式禁用技能 ✅ |
| `review_overview_v1` | 4 | A：review.provider L2271-2285 + `reviewMemoContext.ts` L146 | 总览 |
| `stock_eval_v1` | 4 | A：stockEval.provider L552-608；C：多角色模式 | 未禁技能 |
| `watchlist_purchase_v1` | 3 | A：stockEval.provider L1200-1207（+三维度） | `skillIds:[]` ✅ |
| `channel_holding_v1` | 3 | A：stockEval.provider L1295-1303 | `skillIds:[]` ✅ |
| `hotspot_query_v1` | 6 | A：stockEval.buildUserInput + hotspot.service | 主查询走模式（可能继承技能） |
| `period_review_v1` | 2 | A：hotspot.service L52-89 | 周/月统一 |
| `hotspot_weekly_review_v1` | 4 | A：weeklyReview.handlers | 已被 period_review 取代 |
| `scheduled_ai_watch_v1` | 3 | A：scheduledPlanExecutor + 用户自定义模板 | 模板由用户填，无校验 |
| `investment_event_v1`（v1/v2） | 3/1 | A：investmentEventNormalize L94-118 | 证据白名单 ✅ |
| `investment_event_review_screen_v1` | 1 | A：investmentEventReview L955-977 | 三态枚举 ✅ |
| `tech_pattern_judge_v1` | 1 | B：253 L12 | `SET @var` 单一来源 ✅（但节点 next 指向不存在的 `contract`，见 I-15） |
| `chat_master_v1` | 4 | B：211 / 212 / 239（三代）+ 239 技能 | 意图提示词；三代并存 |
| `chat_dot_confirm_v1` 等 5 条聊天子流程 | 0 | 无提示词（纯工具/确认节点） | — |
| `market_kline_v1` / `market_quote_v1` / `market_sector_v1` / `market_overseas_index_v1` | 0 | 无提示词（纯取数工具） | — |
| `stock_reconcile_v1` / `review_active_etf_v1` / `chat_holding_change_v1` / `chat_new_trade_inquiry_v1` / `channel_manage_v1` | 0 | 无提示词（规则/文案模板） | — |

> 另有仓库根目录残留的**非运行时提示词文件**：`tmp-mode3-prompt.txt` 与 `tmp-mode3-prompt-utf8.txt`（两者内容完全相同，72 行，是早期"持仓复盘"单角色提示词），全仓库无任何引用（`grep` 0 命中）。属于死资产（见 I-16）。

---

## 2. 问题清单

> 影响维度标记：**准**=准确性、**幻**=幻觉、**token**=消耗、**稳**=稳定性。
> 优先级：P0=建议本迭代处理；P1=下个迭代；P2=择机。

---

### I-01【P0】JSON 示例骨架用"中文说明文字"当字段值，模型必然复刻（准/幻/token）

**证据**

- 主提示词骨架（3 份副本同源）：
  - [create-stock-ai-multi-agent-mode.mjs#L139-L146](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L139-L146)
    ```json
    { "dimension": "trend", "analysis": "趋势方向分析（≤50字白话，综合Supertrend/MACD/SMC）" }
    ```
  - 同文件 [#L147-L161](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L147-L161)：`"roleViews": { "long": "多头观点摘要（白话）" }`、`"assessment": "综合评估（白话，先结论）"`、`"suggestions": ["建议1（白话）", "建议2"]`
- 系统已经知道这是事故源，因此加了运行时补丁：
  - [aiMode.provider.ts#L54-L58](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L54-L58)：专门列举这些字符串"仅是字段含义的示意说明，不是可用值"；并说明"系统检测到后将把该只股票整体作废"
  - 同文件 [#L71-L79](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L71-L79)：检测器只认 `≤28 字` 且含 `（白话…）` 的值
  - [review.provider.ts#L1971](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L1971) 代码注释直接写到："**模型可能不服从「占位输出 null」指令（系统提示词表达规则冲突）**"
- **检测缺口（实测字符数）**：骨架里 6 个 `indicatorAnalysis` 示例中
  - `趋势方向分析（≤50字白话，综合Supertrend/MACD/SMC）` = **36 字**
  - `支撑/阻力位分析（≤50字白话，综合Fibonacci/BOLL/SMC）` = **37 字**
  → **超过 28 字阈值，永远检测不到**；且 `collectPlaceholderIssues` 的 `NARRATIVE_FIELDS`（[#L87-L96](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L87-L96)）**根本不含 `indicatorAnalysis`/`strategyAnalysis`**。
  → 结果：最容易被复刻的两类字段（指标/战法分析），恰好是检测器覆盖不到的两类。

**建议**

1. 骨架改为"字段 + 类型 + 极短约束"，不要把"示例值"写成句子：

   ```json
   {
     "stocks": [{
       "code": "string(6位)",
       "assessment": "string ≤80字，先结论",
       "indicatorAnalysis": [{ "dimension": "trend|support|reversal|volatility|volume|divergence", "analysis": "string|null ≤50字" }],
       "strategyAnalysis": [{ "dimension": "pullbackLine|ma3ma8", "analysis": "string|null ≤50字" }]
     }]
   }
   ```
   要点：**凡是"由模型填内容"的位置，一律只写类型/枚举/上限，不写中文说明句**；真正需要说明的内容放到骨架下方的"字段说明"列表，用"字段 → 含义"的映射表达，不用"值"的形式表达。
2. 骨架里出现常量示例的地方（如 `"code": "000063"`、`"name": "中兴通讯"`）改为占位符 `"000000"` 或直接删除（代码里已有权威回写，`matched.code = code` 见 [review.provider.ts#L2870](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2869-L2871)）。
3. 检测器同步改造：`collectPlaceholderIssues` 扩展到 `indicatorAnalysis`/`strategyAnalysis` 的 `analysis`，并把判定从"长度 + （白话…）"改为"是否等于骨架里的示例串 或 匹配 `（≤?\d+字|白话|先结论|示例|字段含义）`"。

**预期收益**

- 主提示词骨架从 **1838 字 → 约 550 字**（省 1288 字/次 ≈ 0.8~0.9K token/次）。逐股复盘每条链路的汇总步都会带这份骨架，50 只持仓的一天复盘约省 **6.4 万字符 ≈ 4 万 token**。
- 从根上降低"占位复刻"发生概率，使现有"纠偏重做（多花 1 次完整调用）"与"净化置空（数据丢失）"的触发率下降；这是**唯一能减少调用次数**的优化方向。
- 骨架变短后，模型注意力更集中在数据块上，指标维度的判读准确性随之提升。

---

### I-02【P0】同一份"股票测评"系统提示词有 3 份脚本副本，且已分叉（稳/token）

**证据**

| 副本 | 行 | 差异 |
|---|---|---|
| [create-stock-ai-multi-agent-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L87-L176) | L87-176 | 有 `【权威融资融券快照】` 解读段（L174），角色名"股票"，字段注释"持仓复盘" |
| [create-type-ai-modes.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-type-ai-modes.mjs#L88-L180) | L88-180 | **没有**融资融券段；用 `{{AI_ROLE}}/{{EXPERTISE}}/{{TYPE_POINT}}` 模板占位（L227-230 逐次 `.replace`） |
| [create-holding-multi-agent-ai-mode.mjs](file:///workspace/qz-backend-yukkvod1/scripts/create-holding-multi-agent-ai-mode.mjs) | 全文 | 第三份近似副本 |

三份的 `PLAIN_LANG`/`ROLE_COMMON`（L15-40 / L44-69）几乎逐字相同。用 `modeName` 回查是否已存在再 PUT 覆盖（[#L229-L238](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L229-L238)），所以**三个脚本谁最后跑，库里就是谁的版本**。

**建议**

- 抽一份 `scripts/prompts/stock-eval-multi-agent.mjs`（导出 `SYSTEM_PROMPT`、`ROLE_COMMON`、`buildAgentConfig(typeDef)`），三个脚本只做参数注入；`create-type-ai-modes.mjs` 的类型差异收敛为 `TYPE_POINT` + `roleFocus` 数据表（已经是这个结构，只需去掉重复的模板副本）。
- 更彻底的方案见 I-09（迁入提示词资产库），脚本只负责 `assetKey` 绑定。
- 去掉 `{{...}}` 手写占位（[#L227-L230](file:///workspace/qz-backend-yukkvod1/scripts/create-type-ai-modes.mjs#L227-L230) 用 `.replace` 链：只替换首个匹配，一旦新增第 4 个占位符而忘了加 replace，`{{X}}` 会**静默留在提示词里**），改用模板字符串插值，或统一走 `renderPromptTemplate` 的 `{{var}}` 校验（缺变量直接报错）。

**预期收益**

- 消除"补丁只打到其中一份"的漂移风险（当前融资融券段就只在 1/3 副本里）。
- 维护成本从 3 处降到 1 处；提示词评审 diff 可读。

---

### I-03【P0】聊天意图提示词在仓库里并存 3 代，语义不同（准/稳）

**证据**

| 代 | 位置 | 长度 | 关键差异 |
|---|---|---|---|
| 第 1 代 | [211SeedChatMasterWorkflow.sql#L91-L98](file:///workspace/qz-backend-yukkvod1/migrations/211SeedChatMasterWorkflow.sql#L91-L98) | 275 字 | route 无 `dot_ask`，参数硬编码 |
| 第 2 代 | [212SeedChatAllWorkflows.sql#L240-L247](file:///workspace/qz-backend-yukkvod1/migrations/212SeedChatAllWorkflows.sql#L240-L247) | 637 字 | 加"能力清单/渠道商清单"，仍无 `dot_ask` |
| 第 3 代 | [239SeedChatIntentAgent.sql#L36](file:///workspace/qz-backend-yukkvod1/migrations/239SeedChatIntentAgent.sql#L36)（L43 再写一遍） | 838 字 | 新增 `dot_ask`、多笔 records、持股变动上下文 |

- 每代都在同一文件里**重复 2~4 次**（definition、`SHA2(...)` 的参数、节点行），字符串是单行 4KB 级文本，改动无法 review。
- 运行期只有第 3 代生效（239 把节点改成 `modeFromInput=intentModeId`），第 1/2 代是**死文本**，但仍在仓库里，任何人"按老文件改提示词"都不会生效。
- 第 3 代又同时把规则写进了**技能正文**（[#L19](file:///workspace/qz-backend-yukkvod1/migrations/239SeedChatIntentAgent.sql#L19)）和**模式系统提示词**（#L36）：同一 mode 绑定该技能，于是同一套规则在 system 里出现 2 次（约 1.1K + 0.9K 字）。

**建议**

- 把意图提示词**只保留在 `ai_modes`**（239 已具备该能力），SQL 迁移里改为"引用模式 id"，不再内联长文本；211/212 的历史文本删除或加 `-- DEPRECATED` 并在文件头写明"运行时以 239/模式为准"。
- 规则与技能**二选一**：技能只放"解析示例与边界案例"（few-shot），模式提示词只放"输出契约与枚举"，避免规则重复。
- 长文本禁止单行：用 `SET @var = '...'`（253 的写法，[#L12](file:///workspace/qz-backend-yukkvod1/migrations/253SeedTechPatternJudgeWorkflow.sql#L12)）或干脆移出 SQL。

**预期收益**

- 意图节点每次调用的 system 从约 2.0K 字降到约 1.0K 字（省 50%，≈0.65K token/轮对话）。
- 消除"改错文件"的高频运维事故（这类事故的症状是"意图突然识别不稳"，极难排查）。

---

### I-04【P0】技能注入与提示词自相矛盾：一边要求"严格遵循 mx-data 技能"，一边说"本环境无法执行技能"（幻/稳）

**证据**

- 要求遵循技能：[create-watchlist-purchase-ai-mode.mjs#L34](file:///workspace/qz-backend-yukkvod1/scripts/create-watchlist-purchase-ai-mode.mjs#L34)「**严格遵循绑定的 mx-data、mx-xuangu 技能说明**」
- 禁止工具：[create-stock-ai-multi-agent-mode.mjs#L100](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L100)「本环境无法执行 mx-data 等技能，禁止输出 tool_calls / tool_used / DSML」；[create-stock L69](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L69)「本环境无法执行技能，禁止尝试调用 mx-data 等工具」
- 运行时再加一道：[aiMode.provider.ts#L1473-L1477](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1473-L1477) `noToolConstraint`；以及 JSON 修复重试 [#L1660-L1669](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1660-L1669)「你刚才输出了工具调用或非 JSON 内容」；还有检测函数 `looksLikeToolCall`（[#L1578-L1582](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1578-L1582)）。

即：**3 处提示词 + 2 段代码，都在防同一件事**，而根因是"把工具型 SKILL.md 当纯文本塞进 system"。

**建议**

1. 明确"技能仅作知识注入，不代替工具"的口径，并把矛盾句统一为一句：
   ```
   【技能使用】系统会把技能文档作为背景知识注入，但本环境不提供工具调用能力：
   不要输出 tool_calls / tool_used / DSML / 函数调用 / XML 标签；所有数值只能引用本次输入中的权威快照块。
   ```
   然后**删除** `create-watchlist-purchase-ai-mode.mjs` 的"严格遵循 mx-data 技能说明"一句。
2. 更强的做法：在调用层直接屏蔽（对不支持 tools 的请求体不传 `tools`，并在 `messages` 里不注入工具型技能），让提示词只承担"业务约束"，不承担"技术能力声明"。
3. 若确实需要实时数据，走已有的 `tool` 节点（`market_*` 系列工作流），而不是让模型自己"想起来调用"。

**预期收益**

- 工具调用式输出（`tool_calls`/DSML）导致的解析失败与"再花一次钱重试"显著减少；`callLlmForJson` 的第二跳回退率下降。
- 可删除约 165 字/次的 `noToolConstraint`（多角色下 4 角色 + 汇总共 5 次）与兜底重试。

---

### I-05【P0】技能注入缺少 4 道基本闸门（token/准/稳）

**证据**

1. **不过滤停用/已删**：[aiMode.provider.ts#L1030-L1039](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1030-L1039)
   ```ts
   return db.select().from(aiSkills).where(inArray(aiSkills.id, skillIds));
   ```
   没有 `enabled = true`、没有 `isNull(deletedAt)`。对比同文件 `attachSkills` 是有过滤的（[#L1452-L1453](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1452-L1453)）。→ **运营在界面上"停用技能"对运行时不生效**。
2. **无长度上限**：[#L1050-L1055](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1050-L1055) 直接拼 `skill.content` 全文；`content` 是 `mediumtext`（[schema.ts#L1131](file:///workspace/qz-backend-yukkvod1/src/db/schema.ts#L1131)）。
3. **多角色下技能完全失效**：`runMultiAgent`（[#L616-L700](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L616-L700)）从不调用 `resolveSkills`，而种子脚本却给"股票AI测评（多角色）"绑定了 mx-data + mx-xuangu（[create-stock#L208-L219](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L208-L219)）。→ 绑定是"假配置"；一旦把 runMode 改回 single，会突然注入数 KB 正文。
4. **空内容技能也在绑定清单里**：[059CreateAiSkills.sql#L50-L55](file:///workspace/qz-backend-yukkvod1/migrations/059CreateAiSkills.sql#L50-L55) 的 5 个技能没有 `content`，`buildSkillAppendix` 用 `skill.content || ''` 会产出只有 `=== 名称（key）===` 的空壳段落。

**建议**

```ts
private async resolveSkills(mode: any, dto: RunAiModeDto) {
  const skillIds = /* ...原逻辑... */;
  if (!skillIds.length) return [];
  return db.select().from(aiSkills).where(and(
    inArray(aiSkills.id, skillIds),
    eq(aiSkills.enabled, true),          // ① 停用即不注入
    isNull(aiSkills.deletedAt),          // ② 软删即不注入
  ));
}
```
并在 `buildSkillAppendix` 里：
```ts
const MAX_SKILL_CHARS = 1500;   // ③ 单技能上限
const MAX_SKILL_TOTAL = 3000;   // ④ 总上限
// 超限时注入「技能索引 + 被截断」提示，而不是静默截断
【技能：mx-data（妙想金融数据）| 已截断，仅保留前 1500 字 | 完整文档见技能库 v{n}】
```
另外：`multi_agent` 分支显式打印"技能已忽略"的日志，或干脆在保存时禁止给 multi_agent 模式绑定技能。

**预期收益**

- 单次调用最多省 3~12K 字符（按 SKILL.md 常见 2~6K/个、绑定 2 个估算）。
  - 已经做了正确示范的链路：`review_stock_v1`、`watchlist_purchase_v1`、`channel_holding_v1`、`hotspot_query_v1` 等在节点里显式写了 `"skillIds":[]`，把模式级绑定覆盖为空（见 [185#L83](file:///workspace/qz-backend-yukkvod1/migrations/185SeedReviewStockWorkflow.sql#L82-L86)、[182](file:///workspace/qz-backend-yukkvod1/migrations/182SeedWatchlistPurchaseWorkflow.sql)、[183](file:///workspace/qz-backend-yukkvod1/migrations/183SeedChannelHoldingWorkflow.sql)、[180](file:///workspace/qz-backend-yukkvod1/migrations/180SeedHotspotQueryWorkflow.sql)）——**这正说明团队已经用"逐节点关掉技能"来给 token 止血**。
  - 仍未关闭的链路：`stock_eval_v1`、`investment_event_v1`、`scheduled_ai_watch_v1`、`period_review_v1` 等走 `modeFromInput` 且不覆盖 `skillIds`，会继承模式绑定。若这些链路的模式绑了 2 个技能，按 N 项扇出计算，日消耗可放大到**百万字符级**。
  - 因此正确的方向不是"逐节点手动关"，而是**默认不注入**（opt-in）：只有节点显式 `skills:[...]` 才注入，从结构上消除这个放大器。
- 堵住"停用了还在生效"这类最难排查的不确定性；消除"绑定无效果"的认知负担。

---

### I-06【P0】枚举约束跨层冲突，只能靠"违规视为未分析"硬压（准/稳）

**证据（同一 `suggest` 字段，三套互斥枚举）**

| 层 | 位置 | 枚举 |
|---|---|---|
| 模式骨架（测评） | [create-stock#L168](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L168) | `关注 / 观望 / 不建议` |
| 工作流追加行（关注股） | [stockEval.provider.ts#L1203-L1205](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L1203-L1205) | `建议购入 / 观望 / 不购入` |
| 工作流追加行（渠道商） | [stockEval.provider.ts#L1300](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L1300) | `继续持有 / 减仓 / 卖出`，且注明「**禁止输出本模式示例中的「关注/观望/不建议」等其它词，违规视为未分析**」 |
| 服务端契约 | [outputContract.handler.ts#L68-L73](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/outputContract.handler.ts#L68-L73) | 只认 `STOCK_EVAL_*` 常量（第三套代码） |

也就是说：**枚举事实源有 4 个**（模式提示词、工作流追加行、`constants/stockEval.ts`、前端展示映射），靠"追加行压过模式"来兜。

**建议**

- 枚举只保留 2 个事实源：**服务端常量（`constants/stockEval.ts`）+ 契约校验**。提示词里改为"引用式的窄枚举"，且**同一个 mode 不再服务多种语义**：
  - 测评链路 `stock_eval_v1` / `review_stock_v1` 用 `关注/观望/不建议`
  - 关注股链路用独立 mode（名称已区分"关注股购入检查"），枚举 `建议购入/观望/不购入`
  - 渠道商链路用独立 mode，枚举 `继续持有/减仓/卖出`
- 若要继续复用同一 mode，则把枚举从"模式提示词"里删掉，只在**节点级追加行**声明（因为节点知道语义），并保留服务端契约兜底。这样"违规视为未分析"这句话可以删除。

**建议改写**（渠道商链路追加行）：
```
【输出约束（覆盖系统提示词中的同名字段定义）】
- suggest 必填，取值仅限：继续持有 | 减仓 | 卖出
- 其余字段沿用系统提示词结构，不要增删字段
```

**预期收益**

- 删除 3 处"禁止输出 XXX"的心理战措辞（约 200 字/次），降低模型在枚举上"左右横跳"的概率。
- 契约校验通过率提升，减少因枚举非法导致的整条 run `OUTPUT_CONTRACT_INVALID`。

---

### I-07【P0】多 Agent 汇总输入按"块头白名单"裁剪，漏块 + 硬截断（幻/准）

**证据**

- 白名单：[aiMode.provider.ts#L196-L199](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L196-L199)
  ```
  /^【(权威行情|权威筹码概览快照|权威技术指标快照|战法维度权威快照|指标维度说明|战法维度说明|大盘广度|今日板块涨幅榜|个股板块归属|上次复盘对照|关联事件)/
  ```
  **不含**：`【权威融资融券快照】`（[stockEval.provider.ts#L588](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L588) 实际生成的块头）、`【本次纳入事件】`、`【本次相关备忘录】`、`【关注事件影响分析】` 等。
- 硬截断：[#L199](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L199) `SYNTH_DIGEST_MAX_CHARS = 6000`，[#L1010](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1010) `digest.slice(0, 6000)` —— **在块中间切断**，模型看到半张表。
- 后果链：汇总步拿不到融资融券数值 → 但汇总约束（[#L1486](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1486)）要求"只有摘要中确实没有该维度数值时才允许 analysis=null"，且禁止编造 → 模型只能在"null"与"编造"之间选，实际表现是**主力/资金维度长期为空**或**编造融资数据**（后者虽被服务端回写覆盖，但会污染 roleViews/assessment 文本）。

**建议**

1. 用**结构化分块**替代正则白名单：由上下文构建方（review/stockEval）输出 `{ blocks: [{ id, title, kind, text }] }`，摘要按 `kind` 保留（`authority` 全留、`context` 截断），而不是按标题猜。
2. 截断改为**按块边界**，并显式告知：
   ```
   【输入摘要】已按块裁剪：完整保留 权威行情/技术指标快照/战法快照/融资融券；省略 N 段背景说明。
   缺失块清单：无
   ```
3. 若某块确实缺失，摘要里显式写 `【权威融资融券快照】本次未取到（不是 0，不得按 0 处理）`，把"缺失"与"零值"分开。

**预期收益**

- 堵住"汇总步无据可依"这一类幻觉（主力资金/杠杆资金维度）。
- 摘要体积从"6K 硬截断 + 丢块"变成"按需保留"，预计在持仓 10~20 只时可**同时**降低字符数（去掉无关背景）与提升完整性。

---

### I-08【P0】单/多 Agent 的 JSON 解析韧性不对称，且 `jsonMode` 靠正则嗅探（稳）

**证据**

| 路径 | JSON 修复重试 | `response_format` |
|---|---|---|
| 单角色 `runSingle` | **无**（[#L533-L544](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L533-L544) 直接 `extractJsonFromText` 后落库） | `expectsJson = /json/i.test(systemContent)`（[#L522](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L522)） |
| 多角色 `callLlmForJson` | **有**（[#L1660-L1679](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1660-L1679) 追加"你刚才输出了工具调用或非 JSON 内容"再试一次） | 同左 |
| 直连 `runDirectLlmJson` | 有（复用 `callLlmForJson`） | 默认开（`jsonMode !== false`） |

注意 `ANTI_PLACEHOLDER_RULE` 的注释明确写到："规则文本刻意不含「json」字样，避免 runSingle 的 expectsJson 探测被误触发"（[#L52](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L52)）——**提示词已经被代码实现细节反向约束**。

**建议**

- 在 `llm` 节点配置里显式声明 `expectJson: true|false`（默认 true，因为绝大多数链路是 JSON），删掉正则嗅探；对纯对话模式（`chat`）显式 `false`。
- 把 `callLlmForJson` 的修复重试下沉为 `runSingle` 的公共步骤（一次修复即可），使三条路径行为一致。
- 修复重试预算写进提示词资产版本里，避免"重试一次"变成隐性成本。

**预期收益**

- 单角色链路（`stock_eval`、`watchlist_purchase`、`channel_holding`、`hotspot` 主查询）解析失败率下降；失败从"整条链路报错"变为"多一次修复调用"。
- 提示词不再需要为"避免触发 json 字样"而扭曲措辞，写法更自然。

---

### I-09【P1】提示词资产库（C-F）已建成但 0 条数据，所有提示词仍走"代码/SQL 内联"（稳/token）

**证据**

- 能力齐备：[aiPromptAsset.service.ts](file:///workspace/qz-backend-yukkvod1/src/services/aiPromptAsset.service.ts#L10-L20)（不可变版本、`{{var}}` 校验、缺失即 `PROMPT_VAR_MISSING`）、[llm.handler.ts#L86-L109](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/llm.handler.ts#L86-L109)（节点可 `promptAssetKey` + 钉版本 + trace 落 `versionNo`）、前端已支持（[useNodeConfigForm.ts#L281-L302](file:///workspace/qz-web-pbzoez8n/src/views/ai/workflow-editor/useNodeConfigForm.ts#L281-L302)）。
- 数据为零：全部迁移中 `INSERT INTO ai_prompt_assets` **0 命中**（`176` 只建表）。
- 于是每个 llm 节点仍靠 `config.input`（内联）或 `modeFromInput`（模式 system_prompt），"这次 run 用了哪一版提示词"对**代码内联**的部分无法回答（只能靠 git blame）。

**建议（分三步，可灰度）**

1. 先迁 3 条高频、纯文本、参数清晰的链路：
   - `review.stock_prompt`（逐股复盘：变量 `code/name/type/summaryHint/indicatorBlock`）
   - `review.overview_prompt`（总览）
   - `chat.intent_prompt`（意图路由）
2. 迁移方式：把现有字符串切段 → 声明变量 → 存为 v1，节点改 `{"promptAssetKey":"review.stock_prompt","promptTarget":"input"}`，与原 `input` 二选一（引擎已强制互斥，[definition.ts#L294-L299](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/definition.ts#L294-L299)）。
3. 保留 `mode.systemPrompt` 作为"表达层"（白话风格），资产作为"任务层"（字段/枚举/边界），两者分工见第 3.1 节。

**预期收益**

- 提示词改动从"发版"降为"发版本号"，可回滚、可审计、可灰度；`PROMPT_VAR_MISSING` 提前暴露变量拼写错误（现状是运行时静默丢内容）。
- 变量化后重复文案可复用，`review` 与 `stock_eval` 的公共段只维护一份。

---

### I-10【P1】"空值语义"有 5 种写法且互相禁用（准/幻）

**证据**

| 说法 | 位置 |
|---|---|
| 输出 `null` | [review.provider.ts#L2794](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2794)、[#L2821](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2821) |
| 禁止 `「暂无权威XX数据」「暂无法确认」` | 同上；[create-stock#L101](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L101)、[PLAIN_LANG#L19](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L19) |
| 允许 `「暂无法确认」` | [PLAIN_LANG#L18](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L18)（叙述字段）、[hotspot#L98](file:///workspace/qz-backend-yukkvod1/src/services/hotspot.service.ts#L98) |
| 允许 `null 或「暂无权威数据」` | [stockEval.provider.ts#L581](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L581) ← **唯一允许该禁语的地方，与 L101 直接冲突** |
| 字符串写 `""` | [hotspot#L50](file:///workspace/qz-backend-yukkvod1/src/services/hotspot.service.ts#L50)（周复盘注释）、[create-watchlist-purchase#L60](file:///workspace/qz-backend-yukkvod1/scripts/create-watchlist-purchase-ai-mode.mjs#L60) |

**建议**

统一成一张"三态表"并写进每条提示词（约 60 字，替代现在散落的 5 处说明）：

```
【空值规则】三态，禁止混用：
- 数值类：缺数据 → null（不要 0、不要空串）
- 分析类：缺数据 → analysis=null（不要写任何"暂无/无法确认"字样）
- 叙述类：缺数据 → 一句话说明缺什么（可写"暂无法确认：未取到融资余额"）
```
然后删除 [stockEval.provider.ts#L581](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L581) 的"或「暂无权威数据」"。

**预期收益**

- 前端"null → 显示 -"与"叙述 → 显示原文"的行为稳定，减少"看上去像数据缺失"的误报。
- 减少服务端清洗逻辑的分支（当前 `isPlaceholderAnalysis` 只按前缀匹配，容易误伤"前期暂无支撑"这种真实分析，见 [review.provider.ts#L1958-L1964](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L1958-L1964)）。

---

### I-11【P1】热点链路的提示词允许"非 JSON 兜底"，与 `jsonMode` 冲突（稳/准）

**证据**

- [hotspot.service.ts#L101](file:///workspace/qz-backend-yukkvod1/src/services/hotspot.service.ts#L101)：「优先输出 JSON：`{"analysis":"值得投资。理由：..."}`；**若无法 JSON，则只输出点评正文**」。
- 该链路走 `aiModeService.run`（[#L112](file:///workspace/qz-backend-yukkvod1/src/services/hotspot.service.ts#L112) 注释），而 `runSingle` 见 "JSON" 字样就开 `response_format=json_object`（I-08）→ 模型**不可能**输出纯正文，提示词的兜底分支是死代码；反过来，若模型因 `json_object` 而吐出 `{"analysis": "..."}`，而调用方按"正文"取字段，两种解析口径并存。
- 同样的问题在 [create-hotspot-ai-mode.mjs#L33-L44](file:///workspace/qz-backend-yukkvod1/scripts/create-hotspot-ai-mode.mjs#L33-L44)：「**若能结构化输出，请在回复末尾附加 JSON 代码块**」+ 一大段散文要求 → 与"只输出 JSON"的模式互斥。

**建议**

- 逐股点评固定为严格 JSON：`{"conclusion":"值得投资|观望|暂不值得投资","analysis":"≤80字"}`
- 热点主查询固定为"先散文总结（≤N 字）+ 末行 JSON"的**单一**格式，并在服务端只解析末行 JSON（`extractJsonFromText` 的切片策略对"末尾代码块"是友好的）。
- 两者都显式声明 `expectJson`，不要留"若无法 JSON"的模糊出口。

**预期收益**

- 消除"有时能解析、有时不能"的不确定性（这类问题在运营看板上表现为"偶发失败"，最难归因）。
- 删除约 60 字模糊措辞。

---

### I-12【P1】短信解析提示词：示例含真实标的与未来日期，且无 JSON 模式/无代码围栏兜底（幻/稳）

**证据**

- [aiParser.provider.ts#L62-L71](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiParser.provider.ts#L62-L71)：示例用 `600519/贵州茅台`、`000858/五粮液`，时间写 `2026-06-20 14:35:00`
- 同文件 [#L86-L95](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiParser.provider.ts#L86-L95)：`max_tokens: 500`、`temperature: 0.1`，**没有** `response_format`
- 同文件 [#L136-L149](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiParser.provider.ts#L136-L149)：`JSON.parse(jsonString)` 直接解析，**不剥离 ```json 围栏**，失败即 `{type:null, error:'JSON解析失败'}`；`confidence` 缺省被填 0.8（`parsed.confidence || 0.8`），把"未给出"伪装成"高置信"

**建议**

```text
你是股票短信结构化解析器。只输出一个 JSON 对象，字段与类型如下（无值填 null，不要用示例值顶替）：
{"type":"trade|signal|null","data":{...按类型字段...},"error":"string|null","confidence":0~1}
规则：金额/数量/价格/时间必须来自短信原文；原文没有的字段填 null，禁止补全；
无法识别时 type=null 且 error 说明原因；不得输出 Markdown。
```
- 示例值改为 `"code":"000000"`，日期改为 `<从原文提取>`；删除具体公司名。
- 解析改用与 `aiMode.provider` 一致的 `extractJsonFromText`（支持围栏/首尾大括号切片），并开 `response_format`（模型不支持时按已有降级逻辑重发）。
- `confidence` 缺失 → `null`，不要 `0.8`。

**预期收益**

- 消除"短信里没有的茅台/五粮液被套进来"的时间相关性幻觉（示例值是最强的锚）。
- 解析失败率下降；`confidence` 语义恢复可解释性。

---

### I-13【P1】占位检测规则有 4 份实现、阈值自相矛盾，且净化是静默的（准/稳）

**证据**

| 实现 | 位置 | 规则 |
|---|---|---|
| 主检测 | [aiMode.provider.ts#L75-L79](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L75-L79) | `≤28 字` 且含 `（白话…）` |
| 角色视图回填 | [aiMode.provider.ts#L1519](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1519) | 另一条正则 `^[\u4e00-\u9fa5A-Za-z（）·]+（白话[^）]*）$` |
| 复盘结构化字段 | [review.provider.ts#L1962-L1964](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L1962-L1964) | 前缀匹配 `^(暂无|暂无法确认|无权威|数据缺失|...)` |
| 历史清洗脚本 | [clean-channel-holding-placeholders.mjs](file:///workspace/qz-backend-yukkvod1/scripts/clean-channel-holding-placeholders.mjs) | 第 4 套 |

- 主检测**不覆盖** `indicatorAnalysis`/`strategyAnalysis`（`NARRATIVE_FIELDS` 只有 7 个叙述字段），并把阈值定在 28 字——恰好低于骨架里 36/37 字的示例（I-01）。
- 净化行为：命中 → 置 `null`、`delete roleViews[k]`（[#L148-L179](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L148-L179)），**只写 warn 日志**，用户侧看到的是"这块没有内容"，无法区分"没数据"与"AI 废话被删"。

**建议**

- 抽出唯一实现 `placeholder.ts`：`isPlaceholderField(value, {kind:'narrative'|'structured'})`，规则改为"**与骨架示例串等值** 或 命中 `（≤?\d+字|白话|先示例|字段含义）`"，不设长度上限（长度上限只在"值极短"时作为加速条件）。
- 覆盖 `indicatorAnalysis[].analysis`、`strategyAnalysis[].analysis`、`roleViews.*`、`eventReview[].review`、`suggestions[]`。
- 净化结果写入 run 输出：`{ dataWarnings: [{ field:'stocks[0].trendAnalysis', reason:'PLACEHOLDER_REMOVED' }] }`，前端显示为"未生成（已拦截占位文案）"。

**预期收益**

- 覆盖率从"7 个叙述字段"提升到"全部生成字段"；36 字这类真实复刻可被拦截。
- 4 份规则合一，改一处即可；`dataWarnings` 让"数据缺失"可观测，避免被误判成模型能力问题。

---

### I-14【P1】用"本条规则优先级最高"来消解分层冲突，条款越叠越多（token/准）

**证据**

- [review.provider.ts#L2794](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2794)：「**该规则优先级高于系统提示词中的表达规则**；禁止输出「暂无权威XX数据」…」
- 同文件 [#L2797](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2797)：同一句再写一遍
- 模式侧也声明"最高优先级"（[create-stock#L93](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L93)「## 〇、最高优先级」），而 `CHAT_SYSTEM_RULES` 又是「【聊天回答规则（最高优先级）】」（[chat.provider.ts#L38](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/chat.provider.ts#L38)）——**三个"最高优先级"**。

**建议**

把层级写死而不是靠形容词：

```
【规则分层】以下三层按序生效，后者不得推翻前者：
L1 数据事实（只能引用权威快照块）  ← 最高
L2 输出契约（字段/枚举/长度，见 schema）
L3 表达风格（白话、术语解释）
```
每层只出现一次，节点追加行只允许**补充 L2 的字段级细节**，不再声明"覆盖系统提示词"。

**预期收益**

删除约 120 字/次的重复优先级声明；模型对"到底听谁的"不再犹豫，长提示词的"前段被后段覆盖"问题减少。

---

### I-15【P1】工作流节点 `next_node_key` 指向不存在的节点（稳）

**证据**

- [253SeedTechPatternJudgeWorkflow.sql#L55-L59](file:///workspace/qz-backend-yukkvod1/migrations/253SeedTechPatternJudgeWorkflow.sql#L55-L59)：`explain` 节点的 `next_node_key = 'contract'`，但本文件只 seed 了 `start/techPatternJudge/explain/finalize/end`，**没有 `contract` 节点**；definition 的边是 `explain → finalize`（[#L17](file:///workspace/qz-backend-yukkvod1/migrations/253SeedTechPatternJudgeWorkflow.sql#L17)）。
- 引擎取边时边优先、节点字段兜底：[engine.ts#L175-L177](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/engine.ts#L175-L177) → 当前被边掩盖，**一旦在编辑器里删掉这条边就会走到不存在的节点**。
- 同文件 [#L61-L65](file:///workspace/qz-backend-yukkvod1/migrations/253SeedTechPatternJudgeWorkflow.sql#L61-L65) 还在 `DELETE` 一个不存在的 `contract` 节点，说明这是"删节点忘了改指针"的残留。

**建议**

- 修正 `next_node_key = 'finalize'`；并在 `definition.ts` 的校验里加一条硬校验：**节点表里的 `next_node_key` 必须存在，或为空**（定义期即 `INVALID_DEFINITION`）。
- 校验位置建议放在发布校验（publish）里，失败信息指明 `nodeKey + 期望目标`。

**预期收益**

- 消除一类"只在特定编辑动作后才复现"的运行时崩溃，这类问题定位成本极高。

---

### I-16【P2】仓库里残留死提示词与非幂等的提示词脚本（稳/token）

**证据**

- `tmp-mode3-prompt.txt` 与 `tmp-mode3-prompt-utf8.txt`：内容完全相同（72 行，早期"持仓复盘"单角色提示词），全仓库 0 引用（`grep` 无命中）。同目录还有 `probe-out.txt`、`probe-em-out.txt`、`.tsc-check.txt` 等调试产物。
- 提示词补丁脚本直接改库、不可回滚：[patch-all-modes-anti-placeholder.mjs](file:///workspace/qz-backend-yukkvod1/scripts/patch-all-modes-anti-placeholder.mjs)、[patch-multi-agent-placeholder.mjs](file:///workspace/qz-backend-yukkvod1/scripts/patch-multi-agent-placeholder.mjs)、[optimize-multi-agent-mode-prompts.mjs](file:///workspace/qz-backend-yukkvod1/scripts/optimize-multi-agent-mode-prompts.mjs)（约 5.4K 字硬编码新提示词，`UPDATE ai_modes`）。
- 技能导入脚本**先删后插**，与 059 自己写的教训相反：059 [#L47-L49](file:///workspace/qz-backend-yukkvod1/migrations/059CreateAiSkills.sql#L47-L49) 明确写"曾用 DELETE + 全量重插，导致每次后端启动技能主键漂移、历史绑定悬空…现改为 INSERT IGNORE"，而 [run-mx-skills-migration.mjs#L51-L56](file:///workspace/qz-backend-yukkvod1/scripts/run-mx-skills-migration.mjs#L51-L56) 仍是 `DELETE FROM ai_skill_versions/ai_skills` + `INSERT`。

**建议**

- 删除两个 `tmp-mode3-prompt*.txt`（或移入 `docs/archive/prompts/` 并加 README 标注"非运行时"）；调试产物不入库（`.gitignore`）。
- 补丁脚本统一改为"迁移编号 + 幂等 + 记录版本"，禁止"直接 UPDATE 覆盖运营已改内容"；对已执行过的补丁脚本标记 `@deprecated`。
- 技能导入改为 `INSERT ... ON DUPLICATE KEY UPDATE`（或 `INSERT IGNORE` + 单独 UPDATE content），保住 `skill_key` 与 id 稳定。

**预期收益**

- 消除"跑一次导入脚本，所有模式的技能绑定静默失效"的风险（`ai_mode_skills` 通过 `innerJoin` 取技能，id 变了绑定就查不到，[aiMode.provider.ts#L307-L316](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L307-L316)）。
- 减少仓库噪声，避免后人误改死提示词。

---

### I-17【P2】提示词选择依赖"模式名称字符串"（稳）

**证据**

- [stockEval.provider.ts#L42-L48](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L42-L48)：`SHARED_STOCK_AI_MODE_NAME = '股票AI测评（多角色）'`、`ENHANCED_WATCHLIST_PURCHASE_AI_MODE_NAME = '关注股购入检查（多维智库）'` 等，用于**决定是否追加三维度上下文**（[#L1222-L1224](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/stockEval.provider.ts#L1222-L1224)）。
- [review.provider.ts#L173-L175](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L173-L175) 同样按名称区分 legacy / shared 模式。
- 种子脚本也是按名称查找（[create-stock#L229](file:///workspace/qz-backend-yukkvod1/scripts/create-stock-ai-multi-agent-mode.mjs#L228-L229)）。

**后果**：运营在界面上把模式名改一个字（很常见的操作），就会导致"三维度上下文不再注入""legacy 回退判定失效"——而界面没有任何提示。

**建议**

- 用稳定标识替代名称：`ai_modes` 增加 `mode_key`（或复用 `sys_configs` 里的 `*_ai_mode_id`），代码只认 id。
- 若短期不能加字段，至少在模式编辑接口里对"被代码引用的名称"加白名单保护（改名需二次确认），并在 rename 时同步 `sys_configs`。

**预期收益**

- 消除"改个名字导致提示词内容变化"的隐性故障（当前只能靠日志猜）。

---

### I-18【P2】定时计划的提示词模板由用户自由填写，服务端无结构校验（稳）

**证据**

- 前端提示语：`placeholder="自定义 AI 提示词模板（systemPrompt），需约束 AI 按固定 JSON 信封返回"`（[ScheduledPlanFormDialog.vue#L55](file:///workspace/qz-web-pbzoez8n/src/views/plans/ScheduledPlanFormDialog.vue#L52-L55)）——**把契约责任推给了用户**。
- 服务端只是把模板当 system prompt 透传：[llm.handler.ts#L141-L145](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/llm.handler.ts#L141-L145)、[scheduledAiWatch.handlers.ts](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/scheduledAiWatch.handlers.ts)（只做非空校验）。

**建议**

- 提供 3 个内置模板（`plain` / `json_envelope` / `alert_only`）作为 `templateKey`，用户模板只允许"追加在固定尾部约束之前"，固定尾段始终追加：
  ```
  【输出契约（不可覆盖）】只输出 JSON：{"viewpoint":"...","reason":"...","risk":"..."}
  ```
- 保存时做一次"是否包含 `{`"的轻校验 + 试运行（`TrialRun`）结果必须能被契约解析。

**预期收益**

- 定时盯盘链路（`scheduled_ai_watch_v1`）的解析失败从"用户写错模板"责任转移回系统，失败率可控。

---

## 3. 建议的目标结构

### 3.1 四层分工（单一事实源）

现在的问题是"同一句话在 4 个层里说"。建议按职责切开，每层只拥有自己的信息：

| 层 | 载体 | 只允许写什么 | 事实源 |
|---|---|---|---|
| **L1 数据事实** | 上下文构建方（review/stockEval/hotspot）拼装的 `【权威…】` 块 | 数值、日期、来源；缺失就显式写"本次未取到" | 服务端取数（唯一） |
| **L2 输出契约** | 提示词资产（`promptAssetKey`）+ 服务端 `outputContractValidate` | 字段名、类型、枚举、长度、可空 | 代码常量（`constants/stockEval.ts` 等） |
| **L3 任务口径** | 提示词资产（每个工作流一份） | 角色、任务、边界、禁止事项 | 资产 v1/v2… |
| **L4 表达风格** | `ai_modes.systemPrompt` | 白话、术语解释、字数上限 | 模式（运营可改） |

关键约束：

- **L2 在提示词里只写一次**（要么在资产里、要么在契约代码里，不能两边各写一套枚举）；
- **L3 不写"优先级高于…"**（分层规则固定，见 I-14）；
- **L4 不写字段/枚举**（避免与 L2 打架）。

### 3.2 改写示例 A：多角色汇总主提示词（3895 字 → 约 1500 字）

**改写要点**：删掉"说明句式示例值"、删掉三段重复约束、删掉与契约重复的枚举说明。

```text
【角色】{{AI_ROLE}}｜【擅长】{{EXPERTISE}}

你负责把 4 个视角（多头/空头/行业/成交量）的结论汇总为一份 JSON。

【规则分层】L1 数据事实 > L2 输出契约 > L3 表达风格；下层不得推翻上层。

【L1 数据事实】
- 只能引用输入中的【权威行情】【权威技术指标快照】【战法维度权威快照】【权威融资融券快照】【输入摘要】。
- 任何数值不得来自训练记忆；快照没有的数值一律 null，禁止用 0、空串或"暂无数据"顶替。
- 缺失块会被显式标注"本次未取到"，视为 null，不是 0。

【L2 输出契约】（字段名不可增删）
{ "summary": { "date": "string", "totalStocks": "number", "riskStats": {"danger":"number","warning":"number","safe":"number"} },
  "stocks": [{ "code":"string(6位)", "name":"string", "price":"number|null", "changePct":"number|null", "dataDate":"string|null",
    "indicatorAnalysis":[{"dimension":"trend|support|reversal|volatility|volume|divergence","analysis":"string|null ≤50字"}],
    "strategyAnalysis":[{"dimension":"pullbackLine|ma3ma8","analysis":"string|null ≤50字"}],
    "assessment":"string ≤80字", "advice":"string ≤80字", "reason":"string ≤80字",
    "suggest":"关注|观望|不建议", "dangerLevel":"safe|warning|danger" }],
  "overallAnalysis":"string ≤200字", "suggestions":["string ≤40字"] }

【L3 表达风格】
- 先结论、再一两句白话原因；专业词首次出现用括号解释；不替用户做买卖决定。
- analysis 只描述结论与依据，不复述数值表。

【禁止】不要输出 markdown、代码围栏、roleViews、tool_calls、DSML、函数调用或任何解释性文字。
```

**收益**：静态提示词从 3895 → 约 1500 字（**‑61%**）。同时因为骨架不再有中文句子，I-01 的复刻动因消失。

### 3.3 改写示例 B：聊天意图提示词（合并"模式 + 技能"两份规则）

现在：模式 838 字 + 技能 1065 字，规则重叠。建议**模式只留契约，技能只留示例**：

```text
【模式侧 L2 契约】只输出 JSON：{"route":"enum","params":{...},"records":[...],"question":"string|null","reason":"string","confidence":0~1}
route ∈ {dot, dot_ask, channel_create, channel_delete, channel_stock_add, channel_stock_delete, event_create, tool, chat}
- tool 时 toolKey 必须来自【可用能力清单】；channel_* 时 channelId 必须来自【渠道商清单】；不得编造。
- 信息不足一律 dot_ask 并在 question 写一句追问；无法归类一律 chat。
- stockCode 必须 6 位数字；未知则留空并 dot_ask。
```
```text
【技能侧 L3 few-shot】（chat-dot-intent，≤400 字）
示例1 输入：做T 0.882*5800（上下文 159278 正T 差额5800）
      输出：{"route":"dot","records":[{"stockCode":"159278","direction":"BUY_FIRST","openPrice":0.882,"openQty":5800}]}
示例2 输入：做T 3笔 0.882*5800
      输出：{"route":"dot_ask","question":"还差2笔，请补充每笔价格与数量"}
示例3 输入：不用登记
      输出：{"route":"chat","question":"已跳过本次登记"}
```

**收益**：意图节点 system 从约 1900 字降到约 900 字（**‑53%**），规则不再两处维护。

### 3.4 改写示例 C：消解"逐股复盘 vs 模式"的规则冲突

现状：模式声明 20+ 字段，逐股提示词"字段仅限 12 个"（[review.provider.ts#L2793](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2793)），并两次写"该规则优先级高于系统提示词"。

建议：把逐股提示词升级为**独立提示词资产**（`review.stock_prompt`），在其中显式声明"本条链路不使用 roleViews/sectorAnalysis/trendAnalysis/mainForceAnalysis"，由资产版本管理。这样：

- 模式可以继续服务"测评"链路（需要全字段）；
- 逐股链路有自己明确的字段集，不再需要"优先级"话术；
- `mergeRoleViewsFromRoles` 回填仍可保留（写的是前端未展示字段，无害但可省）。

> 注意：前端复盘页确实不展示 `sectorAnalysis/trendAnalysis/mainForceAnalysis`（`qz-web` 中仅 `StockDetail/StockEvaluate` 的 `AiStockAssessmentPanel` 使用，见 [AiStockAssessmentPanel.vue#L105-L107](file:///workspace/qz-web-pbzoez8n/src/components/AiStockAssessmentPanel.vue#L105-L107)），所以**"字段仅限 12 个"是有意裁剪，不是 bug**——这也是第 4 节列为"不建议改动"的原因。

### 3.5 量化收益估算（假设：50 只持仓的一次逐股复盘）

| 项 | 现状（字符/次） | 改造后 | 节省（50 只） |
|---|---|---|---|
| 汇总骨架（仅 synth 步） | 3895 | ~1500 | 120K 字符 ≈ 78K token |
| 角色稿（4 角色/只） | ~580×4 | ~380×4 | 40K 字符 ≈ 26K token |
| 防占位规则（5 次/只） | 392×5 | 保留（**不建议删**） | 0 |
| 技能正文 | 逐股已 `skillIds:[]`，=0 | 0 | 0 |
| **合计（静态部分）** | ≈ 9073/只 | ≈ 6300/只 | **≈ 160K 字符 ≈ 105K token（‑30%）** |

> 该表只统计**静态提示词**，不含数据块；改造后调用次数不变（"纯省"，不牺牲信息量）。因骨架不再诱发占位，`纠偏重做`（多花 1 次完整调用）的触发率下降属于第二层收益。

---

## 4. 不建议改动 / 改动风险较高的部分

| # | 位置 | 为什么不建议动 | 若必须动 |
|---|---|---|---|
| 1 | **三层防占位链路**（规则 [#L54-L69](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L54-L69) + 检测 + 净化） | 它是"补丁"，但当前**正在承担真实脏数据的拦截**；删掉后前端会立刻出现"综合评估（白话，先结论）" | 先按 I-01/I-13 改骨架与检测，观察 2 周命中率降到接近 0，再逐层下线 |
| 2 | **权威数据回写**（`stockEvalAuthority`、`applyQuoteToParsed`、`buildAuthoritativeAiSummary`） | 幻觉的**最后一道确定性防线**；任何"少注入快照省 token"的优化都会击穿它 | 只允许往"注入更完整"的方向加 |
| 3 | **`outputContractValidate` 与 `AT_LEAST_ONE_KEYS`**（[outputContract.handler.ts#L68-L79](file:///workspace/qz-backend-yukkvod1/src/modules/ai-workflow/handlers/outputContract.handler.ts#L68-L79)） | 契约是唯一"机器可判"的约束；放宽只是把问题推给前端 | 误报多时先看提示词是否写清，优先改提示词 |
| 4 | **`max_tokens` 夹紧 + `finish_reason=length` 不重试**（[aiMode.provider.ts#L1072-L1086](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1072-L1086)、[#L1655-L1658](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1655-L1658)） | 正确实现（截断重试必然再截断，纯烧钱） | 不要改成"截断也重试" |
| 5 | **seed 迁移的幂等语义**（`ON DUPLICATE KEY UPDATE` / `INSERT IGNORE`） | 059 的事故注释（[#L47-L49](file:///workspace/qz-backend-yukkvod1/migrations/059CreateAiSkills.sql#L47-L49)）已证明 DELETE+INSERT 会导致主键漂移、绑定悬空 | 所有导入脚本按 059 写法来（I-16） |
| 6 | **多角色 `roleViews` 确定性回填**（[#L1496-L1526](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/aiMode.provider.ts#L1496-L1526)） | 让模型在汇总步重复输出 roleViews 会显著增加输出体量与截断概率 | 只能改成"从角色 trace 直接取" |
| 7 | **投资事件 v2 的证据白名单**（[investmentEventNormalize.ts#L94-L118](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/investmentEventNormalize.ts#L94-L118)） | 全仓库**最符合"降幻觉"范式**的一份：只能引用 `evidenceId/historyId`、证据不足必须 `UNVERIFIABLE` | 不要简化"硬性要求 1~5"；只把骨架里的 `0到1或null` 改成 `"number|null"` |
| 8 | **逐股复盘"字段仅限 12 个"**（[review.provider.ts#L2793](file:///workspace/qz-backend-yukkvod1/src/modules/data-analysis/providers/business/review.provider.ts#L2793)） | 前端复盘页不展示这些字段，裁剪是有意的；扩字段只会增加输出长度与截断风险 | 要扩展展示先改前端 |
| 9 | **`dailyQuota` / `preflight` 的调用次数口径**（多角色 1 节点 = N+1 次、占位纠偏 +1 次） | 成本闸门的正确建模；提示词优化不能顺带把口径改小 | 只在实测口径变化时调整 |
| 10 | **把提示词一次性全迁入资产库** | 资产库能力全但 0 条数据、无运营经验；一次性迁移会把"提示词错误"变成"数据错误"，难以回滚 | 按 3.1 分步，一次 1~2 条并保留旧路径开关 |

**中等风险但值得做**：I-08（`expectsJson` 正则改显式配置）——需逐链路核对（`chat` 链路不经 `aiMode`，而热点主查询经 `aiMode` 且提示词含"JSON"字样）。建议先用 `llmCallLog`（`startLlmCall` 已记录请求/响应）统计各链路 `parseStatus=failed` 分布作为基线。

---

## 5. 落地顺序与验证方式

| 阶段 | 内容 | 风险 | 建议验证 |
|---|---|---|---|
| P0-1 | I-01 骨架形式改造（3 份副本 + 逐股 + 总览 + 周复盘） | 低 | `scripts/ai-workflow-contract-smoke.ts`、`scripts/compare-stock-eval.ts` 对照；观察 `AI 输出含 N 个占位说明字段` 日志应从有到无 |
| P0-2 | I-04 + I-05 技能三闸（过滤/上限/日志） | 低 | `scripts/ai-tool-smoke.ts`；手工验证"停用技能后 system 中不再出现 `=== 技能名`" |
| P0-3 | I-06 枚举单一事实源 | 中 | `scripts/ai-workflow-smoke.ts`、`ai-workflow-contract-smoke.ts` |
| P0-4 | I-07 汇总摘要结构化 + 按块截断 | 中 | 构造含融资融券快照的多角色用例，校验汇总 `mainForceAnalysis` 非空 |
| P0-5 | I-08 单链路 JSON 修复重试 | 中 | 用 `llmCallLog` 中 `parseStatus=failed` 的历史样本回放（`scripts/ai-workflow-cd-runtime-smoke.ts`） |
| P1-1 | I-03 意图提示词归一到模式 | 中 | `scripts/chat-stream-smoke.ts`，确认 `dot_ask` 路径可用 |
| P1-2 | I-09 资产库灰度（先逐股 prompt） | 中 | `scripts/ai-prompt-asset-smoke.ts`；run trace 中 `prompt_asset_version_no` 落库 |
| P1-3 | I-10 空值三态表 | 低 | 统计改造前后 `parse_result` 中 `null`/空串/占位文案出现次数 |
| P2 | I-12 / I-15 / I-16 / I-17 / I-18 | 低 | 各自单点验证；I-15 建议直接补定义期校验 |

> 验收标准建议统一：同一批历史输入回放，`parseStatus=success` 比例不下降、占位命中数下降、`prompt_tokens` 下降、`llmCallCount` 不上升。

---

## 附录 A：统计口径与估算方法

- 字符数：Python `len(str)`，中文按 1 字计。
- token 估算：按 DeepSeek 系 tokenizer 常用口径 **1 token ≈ 1.5 个汉字**，即 `token ≈ 字符数 × 0.65`；英文/数字按 1 token ≈ 4 字符近似。**所有 token 数字都是量级估算**，用于比较优化前后，不作为账单依据。
- 未计入：数据块（行情/指标/板块等动态上下文）、输出 token、网络重试。

## 附录 B：审查局限（需要澄清的事实）

1. **生产库中的实际提示词可能与本报告引用的仓库副本不同**：`patch-*.mjs`、`optimize-multi-agent-mode-prompts.mjs` 会直接 `UPDATE ai_modes.system_prompt`，`run-mx-skills-migration.mjs` 会重灌技能。本次无法连接数据库核对，故一律以"仓库内可版本控制的文本"为准，并在相关条目中标注"脚本会覆盖库内内容"。
2. **6 个 mx 技能的 `SKILL.md` 源文件不在两个仓库内**（`/workspace/.trae/skills` 不存在），其体积与质量无法评估；I-05 中技能 token 估算按同类 SKILL.md 常见 2~6K 字/个假设。
3. **未做运行时验证**（未启动服务、未调用 LLM），结论均来自静态阅读；建议按第 5 节用既有 smoke 脚本回归。
4. 本次**只做审查与建议，未修改任何代码或提示词**；本报告是唯一新增文件。

