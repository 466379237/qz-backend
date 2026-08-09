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

表结构以 [`src/db/schema.ts`](./src/db/schema.ts) 为准（当前约 26 张表），勿沿用过时「15 张表」描述。

| 域 | 主要表 |
|----|--------|
| 持仓 | `stock_pool`, `holding_snapshots`, `cleared_holdings_history` |
| 轮次 | `trading_rounds`, `stock_round_records`, `stock_pool.version`（目标收敛为唯一上传驱动轮） |
| 复盘 / 计划 | `review_records`, `review_holdings`, `weekly_plans`, `plan_templates` |
| 遗留 | `trades`（非主路径） |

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
| 对齐计划 | `.trae/documents/股票轮与上传复盘对齐开发计划.md` | 唯一轮对齐与 `trades` 遗留收敛 |

Cursor / Trae 中触发示例：「制定开发计划」「启动本地环境」「后端有哪些表 / 接口」。
