# QZ 股票短信智能分析系统 — 后端服务

> Node.js + Hono + TypeScript + Drizzle ORM + MySQL

本服务支撑 **上传持仓 + 股池管理 + 周计划 + 复盘** 的管理系统后端。  
**不是**下单 / 成交 / 交易流水系统；真实买卖在券商侧完成，本系统在交易结束后接收持仓上传并用于复盘。

---

## 快速开始

```bash
npm install
# 配置 .env 文件
npm run dev
```

本地默认端口 **3000**。健康检查：`http://localhost:3000/api/health`  
完整联调（Docker MySQL + 后端 + 前端）见项目 skills：`.cursor/skills/qz-planner/SKILL.md`（本地开发环境启动）。

## 技术栈

- **运行时**: Node.js 20 LTS
- **框架**: Hono 4.6+
- **语言**: TypeScript 5.4+
- **ORM**: Drizzle ORM 0.38+
- **数据库**: MySQL 8.0

## 开发约定

- **日期字段统一存储格式**：凡写入 `date` 类型列（如 `weekly_plans.plan_date/plan_end_date/week_start_date/week_end_date`）的值，一律固定为 `YYYY-MM-DD`。写入前必须调用 `WeeklyPlanService.toLocalDateStr()` 将 ISO 字符串（带 T/Z）或 Date 对象规范化为 `YYYY-MM-DD`，禁止直接落库 ISO 字符串。新建 / 编辑 / 组计划批量更新三条写入路径均须遵循，写入后禁改协议。此图规避前端提交带 `T/Z` 的 ISO 日期导致 MySQL `date` 列报 `Incorrect date value`（接口返回 5000）的问题。

## 文档

- [API 文档](./API文档.md)
- 领域上下文（产品真相）：[`../.cursor/skills/qz-planner/domain-context.md`](../.cursor/skills/qz-planner/domain-context.md)
- 轮次对齐计划：[`../.trae/documents/股票轮与上传复盘对齐开发计划.md`](../.trae/documents/股票轮与上传复盘对齐开发计划.md)

## 默认账号

- 用户名: `admin`
- 密码: `admin123`

---

## 产品定位与业务逻辑

| 项 | 说明 |
|----|------|
| 系统是什么 | 持仓上传、股池、计划、复盘的 API 服务 |
| 系统不是什么 | 成交录入 / 交易执行系统 |
| 数据入口 | `POST /api/v1/holdings/upload-snapshot`（粘贴 data.md / CSV 文本，非 multipart 文件） |
| 主闭环 | 上传持有 → 更新 `stock_pool` / `holding_snapshots` →（可选）按 `batchId` 发起复盘 |

### 唯一「股票轮」（上传驱动）

系统中只有 **一个**「轮」的业务概念，开/关轮只认上传，不认系统内 BUY/SELL：

1. 上传后新股入池 → **开轮**
2. 后续上传仍含该股（数量可变）→ **同轮**
3. 某次上传不再包含该股 → **关轮**（视为外部已卖光）
4. 再次上传出现该股 → **下一轮**

> 代码中仍存在遗留的 `trades` / BUY 及买卖驱动的轮次逻辑，**非产品主路径**；规划与开发以 `domain-context.md` 为准。

### 关键表（概览）

表结构以 [`src/db/schema.ts`](./src/db/schema.ts) 为准（当前 31 张表），勿沿用过时「26 张表 / 15 张表」描述。

| 域 | 主要表 | 规划注意点 |
|----|--------|-----------|
| 持仓主路径 | `stock_pool`, `holding_snapshots`, `cleared_holdings_history` | 列表读股池；快照由上传写入 |
| 轮次 | `trading_rounds`, `stock_round_records`, `stock_pool.version` | **目标唯一轮**；现状分裂见 `domain-context.md` |
| 遗留交易 | `trades` | 非产品主路径；BUY 语义有误 |
| 计划复盘 | `weekly_plans`, `plan_templates`, `review_records`, `review_holdings` | 复盘依赖 `batchId`；`scheduled_plans` 到期写周计划 |
| 定时计划 | `scheduled_plans` | `task_type`：PLAN（写周计划）/ HOTSPOT_REFRESH（刷新热点）；`recur_type`：WEEKLY/MONTHLY/DELIVERY/WORKDAY；`run_status` + `status_date` 跨日懒重置 |
| 关注 / 日历 | `watchlist`, `calendar_events` | 与成交无关；watchlist 含 AI 测评字段（ai_summary/ai_raw/evaluated_at） |
| 概念板块 | `concept_boards`, `concept_board_stocks` | 独立知识库，非持仓标的；成分股仅代码/名称/备注，不做行情权威字段 |
| 投资关注事件 | `investment_events` | 宏观/行业/公司事件关注 + AI 影响评估（aiEvalStatus 状态机） |
| 操作记录 | `operation_records` | 券商成交明细 Excel 导入存档，**不驱动股池/开关轮**；可汇总成交日走 upload-snapshot |
| 股票测评 | `stock_assessment_conditions`, `stock_prices` | 评估条件判断；实时价/最高价由外部行情同步 |
| 配置用户 | `users`, `sys_configs`, `data_dicts`, `stop_loss_configs` | `sys_configs` 存 AI 功能级模式/模型键；数据字典统一 `dictKey` |
| AI | `ai_skills`, `ai_skill_versions`, `ai_models`, `ai_modes`, `ai_mode_runs` | 多模型+默认；模式可绑定技能与多 Agent；调试运行全量落库 |
| 短信/信号（遗留/不完整） | `sms_records`, `signals`, `signal_sources` | Web 无对应页面；不得规划成交易闭环 |

---

## 交易纪律参考（八句口诀）

> 作为复盘、提醒与 AI 分析口径的参考基准，不参与系统内买卖决策。

1. 不挖深坑不见仓
2. 买横买坑不买竖
3. 连续小涨要大涨进场
4. 急跌无量是洗盘
5. 急跌放量立马撤
6. 快速冲高要回落
7. 连续大涨一定要离场
8. 卖在人声鼎沸处

---

## 关键目录

| 路径 | 说明 |
|------|------|
| `src/routes/` | 路由注册 |
| `src/services/snapshot.service.ts` | 持仓快照上传、清仓、批次 |
| `src/db/schema.ts` | Drizzle Schema（权威表结构） |
| `migrations/` | SQL 迁移 |
| `src/controllers/` / `src/services/` | 控制器与业务逻辑 |

---

## 相关 Skills

路径相对于仓库 `docs/` 根目录。`.trae/skills/` 下有同名副本。

| Skill | 路径 | 何时使用 |
|-------|------|----------|
| **qz-planner** | `.cursor/skills/qz-planner/` | 制定开发计划、启动本地环境；**必读**同目录 `domain-context.md` |
| **qz-reference-backend** | `.cursor/skills/qz-reference-backend/` | 查询 API / 表结构 / 服务层（手册部分过时，**表数以 schema.ts 为准**） |
| **qz-dev-workflow** | `.cursor/skills/qz-dev-workflow/` | 四角色协作开发新功能 |
| **qz-workflow-governance** | `.cursor/skills/qz-workflow-governance/` | AI 业务工作流创建/发布/灰度/优化；开发协作流程分流 |
| 对齐计划 | `.trae/documents/股票轮与上传复盘对齐开发计划.md` | 唯一轮对齐与 `trades` 遗留收敛 |

Cursor / Trae 中触发示例：「制定开发计划」「启动本地环境」「后端有哪些表 / 接口」。
