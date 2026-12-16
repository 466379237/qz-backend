# 日复盘 LLM 调用合并与提示词收敛：补丁操作说明

> 适用仓库：qz-backend（本地路径示例 `D:\project\QZ\stock-sms-system`）
> 涉及提交：`078dd64`、`c72298b`
> 涉及补丁：`single-pass-roles-078dd64.patch`、`p0-prompt-convergence-c72298b.patch`
> 交付范围：仅后端；qz-web 未改；P1/P2 未做；单请求开关默认关闭。

---

## 1. 背景

日复盘原先的链路里，一个 LLM 节点会真实打 **4 个角色 + 1 次汇总 = 5 次** 模型调用：

- 逐股复盘：每只股票 5 次；
- 总览复盘：1 个节点 5 次；
- 按典型一次复盘规模，整次约 **75 次调用 / 32 万 tokens**。

token 疑点主要集中在：

1. 同一只股票的行情、指标、战法、板块、事件、历史复盘等上下文，被 4 个角色和汇总重复携带；
2. 多角色之间“互相替对方辩解”，观点同质化，汇总价值被稀释；
3. 汇总步只拿到角色输出的代码/名称，角色核心 `view` 未真正进入汇总；
4. 提示词中仍要求模型输出数量、成本、市值、盈亏、`stockStatus`、`skillQueries` 等服务端已有或禁工具环境下无意义的字段；
5. 缺数据表达存在“暂无法确认 / 暂无权威数据 / 缺少XX数据”多套口径，容易触发占位检测与重做。

本次补丁做两件事：**A+B 合并调用**（降调用次数）+ **P0 提示词收敛**（降无效 token、减少结构冲突）。

---

## 2. 改动前后对比

### 2.1 A+B：单请求四角色 + 两段式兜底（078dd64）

| 场景 | 改造前 | 改造后 | 说明 |
|---|---|---|---|
| 逐股复盘 | 5 次/股 | 1 次/股 | `executionMode=single_pass_roles`：一次请求产出四角色 `roleViews` + 汇总 |
| 逐股（兜底） | 5 次/股 | 2 次/股 | 解析失败/截断/观点同质化/超时自动切 `two_pass_roles`：角色观点 1 次 + 汇总 1 次 |
| 整次复盘 | 约 75 次 / 32 万 tokens | 约 35 次 / 14 万 tokens（估算） | 按同一复盘规模估算；实际以 `ai_mode_runs` / `llm_call_logs` 为准 |

约束与保护：

- 四角色与汇总模型不一致时，前置校验直接回并行路径，禁止强行合并；
- `roleViews` 缺失/缺键做一次下沉归一化与纠偏；仍然不合格回退两段式；
- 回退时保留 A 已发生的 token 与调用次数，记账不丢；
- `llmCallFactor` 按执行方式估算：single=1、two_pass=2、并行仍为角色数+1；
- 新增配置迁移 259，只加配置行，不改表结构；
- 开关默认关闭，关闭时行为与改造前一致。

### 2.2 P0：提示词收敛（c72298b）

- 合并模式（single_pass/two_pass）只拼**角色视角**，剥离 `role/stance/overall` JSON 示例与输出要求；输出结构由统一契约定义，降低结构漂移与截断；
- 删除多空跨角色义务（“即使看空也要给多头辩解 / 即使看多也要指出空头担忧”），每个角色只给本视角结论；
- 汇总步纳入角色 `view`（≤60 字）与 `overall`（≤80 字），让“综合四角色”真正有输入；汇总输出契约不变；
- 缺数据表达统一为“缺少<具体数据名>数据，无法判断”，结构化字段用 `null`，删除“暂无法确认”许可；占位检测同步覆盖字面 `XX` / `<具体数据名>` / 短值“暂无法确认”；
- 股票测评与 ETF/CB 模板不再要求模型输出 `quantity/costPrice/currentPrice/marketValue/totalCost/pnl/pnlRatio/stockStatus/skillQueries`，改为服务端权威回填；
- 并行模式仍使用完整角色提示词，行为保持不变。

范围说明：

- **P1/P2 未做**：战法维度口径修正、角色证据块映射、复盘 `suggest` 枚举、逐股大盘上下文裁剪等均未实施；
- **qz-web 未改**：未改前端字段、未改下游 DTO；
- 持仓多智能体模式（非证券测评契约）只做了跨角色义务与措辞统一，没有移除其自身用于持仓汇总的字段，避免破坏其独立聚合逻辑。

---

## 3. 补丁清单与依赖顺序

必须按顺序应用：

1. `single-pass-roles-078dd64.patch`
2. `p0-prompt-convergence-c72298b.patch`

第二笔修改了第一笔涉及的 `aiMode.provider.ts` 与 `review.provider.ts`，顺序颠倒会冲突。

### 3.1 078dd64（A+B 单请求合并）

文件清单（11 个）：

- `migrations/259AddAiModeSinglePassConfig.sql`（新增）
- `package.json`
- `scripts/compare-single-pass-roles.ts`（新增）
- `src/migrate.ts`
- `src/modules/ai-workflow/handlers/llm.handler.ts`
- `src/modules/ai-workflow/llmCallFactor.ts`
- `src/modules/data-analysis/providers/aiMode.provider.ts`
- `src/modules/data-analysis/providers/business/review.provider.ts`
- `src/modules/data-analysis/providers/roleViewDiversity.ts`（新增）
- `src/services/sysConfig.service.ts`
- `src/types/index.ts`

### 3.2 c72298b（P0 提示词收敛）

文件清单（11 个）：

- `package.json`
- `scripts/create-holding-multi-agent-ai-mode.mjs`
- `scripts/create-stock-ai-multi-agent-mode.mjs`
- `scripts/create-type-ai-modes.mjs`
- `scripts/patch-all-modes-anti-placeholder.mjs`
- `scripts/patch-multi-agent-placeholder.mjs`
- `scripts/patch-multi-agent-prompt-p0.ts`（新增）
- `src/modules/data-analysis/providers/agentPromptCompat.ts`（新增）
- `src/modules/data-analysis/providers/aiMode.provider.ts`
- `src/modules/data-analysis/providers/business/review.provider.ts`
- `src/modules/data-analysis/providers/business/stockEval.provider.ts`

---

## 4. 本地操作步骤（Windows）

以下命令在 **cmd** 中执行；PowerShell 把 `cd /d` 换成 `Set-Location` 即可。

### 4.1 应用前检查

```bat
cd /d D:\project\QZ\stock-sms-system
git status
git branch --show-current
git remote -v
git log --oneline -3
```

要求：

- 工作区干净（有改动先 `git stash` 或另行提交）；
- 当前分支为 `main`（或你准备发版的集成分支）；
- 远程指向正确的 qz-backend 仓库。

如果本地落后，先同步：

```bat
git fetch origin
git checkout main
git pull --ff-only origin main
```

把两个补丁文件放到仓库根目录，或直接使用其绝对路径。

### 4.2 应用补丁（推荐 git am）

```bat
git am --3way "D:\project\QZ\stock-sms-system\single-pass-roles-078dd64.patch"
git am --3way "D:\project\QZ\stock-sms-system\p0-prompt-convergence-c72298b.patch"
git log --oneline -3
```

确认生成两笔提交，且文件清单与第 3 节一致。

### 4.3 冲突处理（git am 失败时）

```bat
git am --abort
git apply --index --3way "D:\project\QZ\stock-sms-system\single-pass-roles-078dd64.patch"
git apply --index --3way "D:\project\QZ\stock-sms-system\p0-prompt-convergence-c72298b.patch"
git status
```

- 若第二个补丁冲突，先解决冲突文件，再 `git add <冲突文件>`；
- 两个补丁都用 `--index` 应用后，改动会一起进入暂存区，确认后提交：

```bat
git commit -m "feat(ai): 日复盘单请求四角色 + P0 提示词收敛"
```

> 不建议用 `git apply` 后直接 `git add -A`；请按补丁文件清单逐项确认。

### 4.4 安装依赖与静态验证

```bat
npm ci
npm run lint
npm run build
npm run compare:single-pass
```

说明：

- `compare:single-pass` 默认只做 dry-run，校验 15 个股 + 6 总览 fixture 与阈值；**没有 LLM Key 时会明确打印“未验证”**，这是预期行为；
- 真实对照需要数据库与带 Key 的模型，并显式设置 `EQUIV_REAL=1`（会产生调用费用）：

```bat
set EQUIV_REAL=1
npm run compare:single-pass
```

### 4.5 推送

```bat
git push origin main
```

---

## 5. 数据库步骤

### 5.1 执行 259 迁移

259 只新增 3 条 `sys_configs`，不改表结构。按项目既有迁移流程执行；本项目仓库内的命令为：

```bat
npm run db:migrate
```

执行前确认：

- 本地 `migrations/` 中 259 之后没有与 `259AddAiModeSinglePassConfig.sql` 冲突的同号文件；
- 执行后确认三行配置存在：

```sql
SELECT config_key, config_value, enabled
FROM sys_configs
WHERE config_key IN (
  'ai_mode_single_pass_enabled',
  'ai_mode_single_pass_user_ids',
  'ai_mode_single_pass_max_tokens'
);
```

默认值应为：

| config_key | 默认值 | 含义 |
|---|---|---|
| `ai_mode_single_pass_enabled` | `false` | 总开关，默认关闭 |
| `ai_mode_single_pass_user_ids` | 空 | 灰度用户白名单，逗号分隔；`*` 表示全量 |
| `ai_mode_single_pass_max_tokens` | `16384` | 单请求输出上限，最终按模型能力夹紧 |

### 5.2 存量提示词补丁（先 dry-run，再执行）

补丁脚本会升级 `ai_modes` 中多角色模式的 `system_prompt` 与 `agent_config.roles[].systemPrompt`：

- 只处理模板原文；
- 已被自定义的内容会跳过，并逐条打印原因；
- 已升级过的模式幂等跳过；
- 不会改角色数量、不会改 `roleViews` 四键。

**执行前必须备份**（二选一，任选其一即可）：

```sql
-- 方式一：表级备份（只备份相关列）
CREATE TABLE ai_modes_backup_20261216 AS
SELECT id, mode_name, system_prompt, agent_config, updated_at
FROM ai_modes;
```

```bat
:: 方式二：整表导出
mysqldump -u <用户名> -p <数据库名> ai_modes > ai_modes_backup_20261216.sql
```

先预览：

```bat
npm run patch:multi-agent-prompt-p0 -- --dry-run
```

重点查看输出中的：

- `更新 N 个`：将被升级的 mode 数量；
- `跳过明细`：被判定为自定义、不会覆盖的角色/提示词。

确认无误后执行：

```bat
npm run patch:multi-agent-prompt-p0
```

> 该补丁不是“一键可回滚”的数据库迁移，回滚需要依赖第 8 节的备份恢复。

---

## 6. 开关与灰度

### 6.1 开关默认关闭

`ai_mode_single_pass_enabled=false` 时，即使模式配置了 `executionMode=single_pass_roles`，运行时也会回并行角色路径，行为与改造前一致。

### 6.2 开启方式

1）打开总开关：

```sql
UPDATE sys_configs
SET config_value = 'true', updated_at = NOW()
WHERE config_key = 'ai_mode_single_pass_enabled'
  AND deleted_at IS NULL;
```

2）配置灰度白名单（示例：用户 id 123、456）：

```sql
UPDATE sys_configs
SET config_value = '123,456', updated_at = NOW()
WHERE config_key = 'ai_mode_single_pass_user_ids'
  AND deleted_at IS NULL;
```

`*` 表示全量，不建议首次上线就使用。

3）给目标模式设置执行方式（后台模式编辑保存，或 SQL）。先查模式：

```sql
SELECT id, mode_name, run_mode
FROM ai_modes
WHERE run_mode = 'multi_agent' AND deleted_at IS NULL;
```

再设置（示例 `modeId` 请替换）：

```sql
UPDATE ai_modes
SET agent_config = JSON_SET(CAST(agent_config AS JSON), '$.executionMode', 'single_pass_roles')
WHERE id = <modeId>;
```

可选值：

- `single_pass_roles`：方案 A，失败自动回退 B；
- `two_pass_roles`：强制方案 B；
- `parallel_roles` 或删除该键：并行路径。

> 只开总开关、不设置 `executionMode`，不会发生单请求合并。

### 6.3 建议灰度节奏

1. 保持总开关关闭，先应用补丁并完成 lint/build；
2. 只把 1 个测试用户加入白名单，打开总开关，对 1 个模式设 `single_pass_roles`；
3. 观察至少若干个交易日或一批复盘，再扩大白名单；
4. 若回退率或解析失败率明显高于基线，先关闭总开关，再排查提示词/模型。

建议观察指标：

- 解析失败率：`ai_mode_runs.parse_status = 'failed'` 占比；
- 回退率：`ai_mode_runs.request_log` 中出现 `single_pass_fallback` 或 `runMode=two_pass_roles` 的比例；
- p95 延迟：`ai_mode_runs.duration_ms`、`llm_call_logs.duration_ms`；
- 单股 token：`ai_mode_runs.prompt_tokens/completion_tokens`、`llm_call_logs.total_tokens`；
- 调用次数：`llm_call_logs` 按复盘批次聚合。

---

## 7. 验证清单与未验证项

### 已在本仓库环境完成

- [x] `npm run lint`（`tsc --noEmit`）通过
- [x] `npm run build`（`tsc`）通过
- [x] `npm run compare:single-pass` dry-run 通过：15 个股 + 6 总览 fixture、代码/契约/差异度自检
- [x] 模板与补丁脚本 `node --check` 通过
- [x] 纯函数自测：合并提示词不含角色 `stance/overall` JSON；汇总输入包含 `view/overall`；占位检测覆盖字面 `XX`、`<具体数据名>`、`暂无法确认`，不误伤“缺少成交量数据，无法判断”

### 未验证（不要视为已完成）

- [ ] **真实 LLM 等价性对比**：本环境没有 LLM Key，未执行；脚本会打印“未验证”
- [ ] **259 迁移**：本环境没有数据库，未实际执行
- [ ] **存量提示词补丁**：本环境没有数据库，`--dry-run` 与实际写入均未执行；“哪些模式会被跳过”的清单需在有库环境确认
- [ ] **真实复盘效果**：未跑真实日复盘，观点差异度、截断率、汇总质量、p95 延迟均未验证

---

## 8. 回滚方案

按影响面从小到大：

### 8.1 关闭单请求（最快，无需回滚代码）

```sql
UPDATE sys_configs
SET config_value = 'false', updated_at = NOW()
WHERE config_key = 'ai_mode_single_pass_enabled'
  AND deleted_at IS NULL;
```

关闭后运行时回到并行角色路径。

### 8.2 移除 executionMode

后台模式编辑删除该键，或：

```sql
UPDATE ai_modes
SET agent_config = JSON_REMOVE(CAST(agent_config AS JSON), '$.executionMode')
WHERE id = <modeId>;
```

删除后即使总开关开启，也不会走单请求/两段式。

### 8.3 回退代码提交

按逆序回退：

```bat
git revert --no-edit c72298b
git revert --no-edit 078dd64
git push origin main
```

> 如果本地是用 `git am` 应用的，提交号应为 `078dd64` / `c72298b`；若冲突后手工重新提交，请用 `git log` 找到实际提交号再 revert。

### 8.4 恢复 ai_modes

如果做了表级备份：

```sql
UPDATE ai_modes m
JOIN ai_modes_backup_20261216 b ON b.id = m.id
SET m.system_prompt = b.system_prompt,
    m.agent_config  = b.agent_config,
    m.updated_at    = NOW();
```

如果是整表 `mysqldump` 备份，恢复 `ai_modes` 表即可；注意这会覆盖备份之后对该表的新改动，执行前先确认。

---

## 9. 风险提示

1. **存量提示词补丁不能一键回滚**：它直接改 `ai_modes.system_prompt` 与 `agent_config`，务必先 `--dry-run`、先备份，并保留“跳过明细”以便核对哪些模式未被升级。
2. **单请求可能接近工作流节点超时**：一次请求要输出四角色观点 + 汇总，耗时高于单角色调用；本次没有改引擎/节点超时配置，上线后需重点观察 p95 与超时率。若频繁超时，先缩小灰度或提高单请求 `max_tokens`，再评估节点超时。
3. **开关与 executionMode 是两道门**：只开总开关不会生效；只设 executionMode 但开关关闭时仍走并行。排障时先确认两者。
4. **llmCallFactor 是估算口径**：`single_pass_roles` 按 1 次估算，用于预检/预估；真实调用次数与 token 以运行时回传与 `llm_call_logs` 为准，回退 B 时实际可能为 3 次。
5. **P1/P2 未实施**：战法维度口径、角色证据映射、复盘 `suggest` 枚举、逐股大盘上下文裁剪等仍保持原状，不要按“已优化”对外说明。
6. **持仓多智能体模式**：本次只统一了跨角色义务与缺数据措辞，没有移除该模式自身用于持仓计算的字段；如果后续也要求服务端回填，需要单独评估其汇总契约。
