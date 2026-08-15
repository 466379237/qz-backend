# 股票短信智能分析系统 — 后端 API 接口文档

> **版本**: v1.1 | **更新日期**: 2026-06-21
> **基础URL**: `http://localhost:3000/api/v1`

---

## 目录

- [1. 通用约定](#1-通用约定)
  - [1.1 统一响应格式](#11-统一响应格式)
  - [1.2 认证方式](#12-认证方式)
  - [1.3 分页参数](#13-分页参数)
  - [1.4 错误码表](#14-错误码表)
- [2. 认证模块](#2-认证模块)
- [3. 短信模块](#3-短信模块)
- [4. 交易模块](#4-交易模块)
- [5. 持仓模块](#5-持仓模块)
- [6. 信号模块](#6-信号模块)
- [7. 信号来源模块](#7-信号来源模块)
- [8. 周计划模块 (v1.1)](#8-周计划模块-v11)
- [9. 关注列表模块 (v1.1)](#9-关注列表模块-v11)
- [10. 首页仪表盘模块 (v1.1)](#10-首页仪表盘模块-v11)
- [11. 健康检查](#11-健康检查)
- [12. 接口速查表](#12-接口速查表)

---

## 1. 通用约定

### 1.1 统一响应格式

```json
// 成功响应
{ "code": 0, "data": {...}, "message": "success" }

// 分页响应
{
  "code": 0,
  "data": { "list": [...], "total": 45, "page": 1, "pageSize": 20 },
  "message": "success"
}

// 错误响应
{ "code": 1001, "data": null, "message": "参数校验失败：stockCode 不能为空" }
```

### 1.2 认证方式

| 认证类型 | 适用接口 | 说明 |
|----------|----------|------|
| **免认证** | `POST /auth/login`、`POST /sms/report`、`GET /api/health` | 无需 Token |
| **JWT Bearer** | 其余所有接口 | Header: `Authorization: Bearer <token>` |

### 1.3 分页参数

所有支持分页的 GET 接口统一使用：

| 参数 | 类型 | 默认值 | 约束 | 说明 |
|------|------|--------|------|------|
| `page` | number | 1 | ≥ 1 | 页码 |
| `pageSize` | number | 20 | 1 ~ 100 | 每页条数 |
| `sortBy` | string | - | - | 排序字段 |
| `sortOrder` | string | desc | asc / desc | 排序方向 |

### 1.4 错误码表

| 错误码 | HTTP 状态码 | 说明 |
|--------|-------------|------|
| 0 | 200 | 成功 |
| 1001 | 400 | 参数校验失败 |
| 1003 | 401 | 未授权 / Token 无效或过期 |
| 1004 | 403 | 无权限访问 |
| 1005 | 404 | 资源不存在 |
| 1101 | 401 | 用户名或密码错误 |
| 1102 | 403 | 账户已被禁用 |
| 2001 | 409 | 短信重复上报（幂等命中） |
| 3001 | 429 | 请求频率超限 |
| 5000 | 500 | 服务器内部错误 |

---

## 2. 认证模块

### 2.1 POST /auth/login — 用户登录

获取 JWT Token，Web 端和 App 端共用。

**认证**：无需

**请求体**：

```json
{
  "username": "admin",
  "password": "admin123"
}
```

**成功响应 (200)**：

```json
{
  "code": 0,
  "data": {
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "user": {
      "id": 1,
      "username": "admin",
      "displayName": "管理员",
      "role": "ADMIN",
      "lastLoginAt": null
    }
  },
  "message": "success"
}
```

**失败响应 (401)**：

```json
{ "code": 1101, "data": null, "message": "用户名或密码错误" }
```

---

### 2.2 POST /auth/logout — 用户登出

**认证**：JWT

**请求头**：`Authorization: Bearer <token>`

**成功响应**：

```json
{ "code": 0, "data": null, "message": "已登出" }
```

---

### 2.3 GET /auth/profile — 获取当前用户信息

**认证**：JWT

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "id": 1,
    "username": "admin",
    "displayName": "管理员",
    "role": "ADMIN",
    "lastLoginAt": "2026-06-21T06:03:10.000Z"
  },
  "message": "success"
}
```

---

## 3. 短信模块

### 3.1 POST /sms/report — App 上报短信

鸿蒙 App 端上报采集到的短信。**不需要 JWT**，使用 `device_id` 鉴权。

**认证**：device_id 鉴权（无需 JWT）

**请求体**：

```json
{
  "deviceId": "harmony-xxx-uuid",
  "smsList": [
    {
      "address": "95079",
      "body": "【东方财富】您的买入委托已成交，证券名称:贵州茅台 证券代码:600519 买入 成交数量:100股 成交价格:1688.50元",
      "date": 1719019200000,
      "type": 1
    }
  ]
}
```

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "total": 5,
    "inserted": 4,
    "skipped": 1,
    "parseQueueLength": 4
  },
  "message": "success"
}
```

**失败响应 (400)**：

```json
{ "code": 1001, "data": null, "message": "deviceId 不能为空" }
```

---

### 3.2 GET /sms — 查询短信列表

**认证**：JWT

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| page | number | 否 | 默认 1 |
| pageSize | number | 否 | 默认 20 |
| smsType | string | 否 | 过滤：TRADE_CONFIRM / MEMBER_SIGNAL / UNKNOWN |
| parseStatus | string | 否 | 过滤：PENDING / PARSED / FAILED / MANUAL |
| startDate | string | 否 | 起始日期 YYYY-MM-DD |
| endDate | string | 否 | 结束日期 YYYY-MM-DD |
| sortBy | string | 否 | 排序字段 |
| sortOrder | string | 否 | asc / desc |

**成功响应**：PaginatedResponse

---

### 3.3 GET /sms/:id — 查询单条短信详情

**认证**：JWT

**路径参数**：`id` — 短信记录 ID

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deviceId": "...", "smsContent": "...", ... }, "message": "success" }
```

**失败响应 (404)**：

```json
{ "code": 1005, "data": null, "message": "短信记录不存在" }
```

---

### 3.4 DELETE /sms/:id — 逻辑删除短信

**认证**：JWT

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deletedAt": "2026-06-21T13:00:00.000Z" }, "message": "删除成功" }
```

---

## 4. 交易模块

### 4.1 GET /trades — 查询交易记录

**认证**：JWT

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| page | number | 否 | 默认 1 |
| pageSize | number | 否 | 默认 20 |
| stockCode | string | 否 | 股票代码过滤 |
| direction | string | 否 | BUY / SELL |
| startDate | string | 否 | 交易日期起始 |
| endDate | string | 否 | 交易日期结束 |
| sortBy | string | 否 | 排序字段 |
| sortOrder | string | 否 | asc / desc |

**成功响应**：PaginatedResponse

---

### 4.2 POST /trades — 手动创建交易

**认证**：JWT

**请求体**：

```json
{
  "stockCode": "600519",
  "direction": "BUY",
  "quantity": 100,
  "price": 1688.50,
  "tradeDate": "2026-06-20",
  "note": "网络触发买入"
}
```

**成功响应 (201)**：

```json
{ "code": 0, "data": { "id": 1, "stockCode": "600519", ... }, "message": "创建成功" }
```

**失败响应 (400)**：

```json
{ "code": 1001, "data": null, "message": "direction 必须为 BUY 或 SELL" }
```

---

### 4.3 PUT /trades/:id — 修改交易记录

**认证**：JWT

**请求体**：同 POST，所有字段可选

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, ... }, "message": "更新成功" }
```

**失败响应 (404)**：

```json
{ "code": 1005, "data": null, "message": "交易记录不存在" }
```

---

### 4.4 DELETE /trades/:id — 逻辑删除交易

**认证**：JWT

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deletedAt": "..." }, "message": "删除成功" }
```

---

## 5. 持仓模块

### 5.1 GET /holdings — 查询当前持仓

基于交易记录实时计算，不持久化。

**认证**：JWT

**成功响应**：

```json
{
  "code": 0,
  "data": [
    {
      "stockCode": "600519",
      "stockName": "贵州茅台",
      "totalBuyQuantity": 200,
      "totalSellQuantity": 0,
      "holdingQuantity": 200,
      "avgBuyPrice": 1680.25,
      "avgCostPrice": 1680.25,
      "totalCost": 336050.00,
      "latestPrice": 1700.00,
      "marketValue": 340000.00,
      "unrealizedPnl": 3950.00,
      "pnlRatio": 1.18,
      "updatedAt": "2026-06-21T06:00:00.000Z"
    }
  ],
  "message": "success"
}
```

---

### 5.2 GET /holdings/:stockCode — 查询单只股票持仓

**认证**：JWT

**路径参数**：`stockCode` — 6位股票代码

**成功响应**：单条 HoldingView 对象

**失败响应 (404)**：

```json
{ "code": 1005, "data": null, "message": "该股票无持仓记录" }
```

---

## 6. 信号模块

### 6.1 GET /signals — 查询信号列表

**认证**：JWT

**Query 参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| page | number | 默认 1 |
| pageSize | number | 默认 20 |
| sourceName | string | 信号来源名称过滤 |
| signalType | string | BUY / SELL / STOP_LOSS / TAKE_PROFIT / WATCH |
| stockCode | string | 股票代码 |
| startDate | string | 信号时间起始 |
| endDate | string | 信号时间结束 |

**成功响应**：PaginatedResponse

---

### 6.2 PUT /signals/:id/trigger — 触发信号

标记信号为已跟随，可关联交易记录。

**认证**：JWT

**请求体**：

```json
{ "tradeId": 3 }
```

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "tradeId": 3 }, "message": "信号已触发" }
```

---

## 7. 信号来源模块

### 7.1 GET /signalSources — 查询信号来源列表

**认证**：JWT

**成功响应**：

```json
{
  "code": 0,
  "data": [
    { "id": 1, "sourceName": "东方财富", "sourcePhone": "95079", "keywordPattern": "东方财富|委托|成交", "enabled": true, "createdAt": "...", "updatedAt": "..." }
  ],
  "message": "success"
}
```

---

### 7.2 POST /signalSources — 新增信号来源

**认证**：JWT

**请求体**：

```json
{
  "sourceName": "牛人团A",
  "sourcePhone": "10690xxxx",
  "keywordPattern": "牛人团|买入信号",
  "enabled": true
}
```

**成功响应**：

```json
{ "code": 0, "data": { "id": 2, ... }, "message": "创建成功" }
```

---

### 7.3 PUT /signalSources/:id — 修改信号来源

**认证**：JWT

**请求体**：所有字段可选

---

### 7.4 DELETE /signalSources/:id — 删除信号来源

**认证**：JWT

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deletedAt": "..." }, "message": "删除成功" }
```

---

## 8. 周计划模块 (v1.1)

### 8.1 GET /weeklyPlans — 查询周计划列表

**认证**：JWT

**Query 参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| page | number | 默认 1 |
| pageSize | number | 默认 20 |
| weekYear | number | 年份，如 2026 |
| weekNumber | number | ISO周数，如 25 |
| status | string | PENDING / EXECUTED / CANCELLED |
| stockCode | string | 股票代码过滤 |

**成功响应**：PaginatedResponse

---

### 8.2 POST /weeklyPlans — 创建周计划

**认证**：JWT

**请求体**：

```json
{
  "stockCode": "600519",
  "stockName": "贵州茅台",
  "action": "BUY",
  "targetPrice": 1680.00,
  "weekYear": 2026,
  "weekNumber": 25,
  "note": "等待回调至1680附近建仓"
}
```

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, ... }, "message": "创建成功" }
```

---

### 8.3 PUT /weeklyPlans/:id — 编辑周计划

**认证**：JWT

---

### 8.4 DELETE /weeklyPlans/:id — 删除周计划

**认证**：JWT

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deletedAt": "..." }, "message": "删除成功" }
```

---

### 8.5 PATCH /weeklyPlans/:id/status — 更新周计划状态

**认证**：JWT

**请求体**：

```json
{
  "status": "EXECUTED",
  "executedTradeId": 3
}
```

状态流转：`PENDING` → `EXECUTED` / `CANCELLED`

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "status": "EXECUTED", ... }, "message": "状态已更新" }
```

---

## 9. 关注列表模块 (v1.1)

### 9.1 GET /watchlist — 查询关注列表

**认证**：JWT

**Query 参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| status | string | WATCHING / HOLDING / PAST_HOLDING |
| stockCode | string | 股票代码过滤 |

**成功响应**：

```json
{
  "code": 0,
  "data": [
    { "id": 1, "stockCode": "000858", "stockName": "五粮液", "source": "MANUAL", "status": "WATCHING", "note": "关注突破前高", ... }
  ],
  "message": "success"
}
```

---

### 9.2 POST /watchlist — 添加关注

**认证**：JWT

**请求体**：

```json
{
  "stockCode": "000858",
  "stockName": "五粮液",
  "source": "MANUAL",
  "sourceChannel": null,
  "note": "关注突破前高"
}
```

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, ... }, "message": "关注成功" }
```

---

### 9.3 PUT /watchlist/:id — 编辑关注

**认证**：JWT

---

### 9.4 DELETE /watchlist/:id — 删除关注

**认证**：JWT

**成功响应**：

```json
{ "code": 0, "data": { "id": 1, "deletedAt": "..." }, "message": "删除成功" }
```

---

### 9.5 POST /watchlist/:id/promote — 关注转持有

创建买入交易并更新关注状态。

**认证**：JWT

**请求体**：

```json
{
  "tradeType": "BUY",
  "quantity": 500,
  "price": 156.20,
  "tradeTime": "2026-06-20T09:30:00+08:00"
}
```

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "tradeId": 3,
    "watchlistId": 1,
    "message": "已创建买入交易并更新关注状态"
  },
  "message": "关注转持有成功"
}
```

**失败响应 (400)**：

```json
{ "code": 2001, "data": null, "message": "仅关注中的股票可转持有" }
```

---

## 10. 首页仪表盘模块 (v1.1)

### 10.1 GET /dashboard/holdings — 首页持仓数据

**认证**：JWT

同 `GET /holdings`，专为 App 首页提供。

---

### 10.2 GET /dashboard/trades/today — 当天交易记录

**认证**：JWT

返回当天的所有交易记录（按时间倒序）。

---

### 10.3 GET /dashboard/weeklyPlans — 首页当前周计划

**认证**：JWT

返回当前周的所有周计划。

---

### 10.4 GET /dashboard/summary — 仪表盘聚合数据

**认证**：JWT

聚合持仓、今日交易、活跃信号、关注数量，减少前端请求次数。

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "holdingCount": 3,
    "todayTradeCount": 2,
    "activeSignalCount": 0,
    "watchlistCount": 0,
    "recentTrades": [],
    "holdings": []
  },
  "message": "success"
}
```

---

### 10.5 GET /channels/grouped — 频道分组查询

返回持有/过去持有/留意关注三组数据（三Tab）。

**认证**：JWT

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "holding": [],
    "pastHolding": [],
    "watching": []
  },
  "message": "success"
}
```

---

## 11. 健康检查

### GET /api/health — 服务健康检查

**认证**：无需

**成功响应**：

```json
{
  "code": 0,
  "data": {
    "status": "ok",
    "timestamp": "2026-06-21T05:57:30.786Z"
  },
  "message": "success"
}
```

---

## 12. 接口速查表

| 方法 | 路径 | 认证 | 说明 | 版本 |
|------|------|------|------|------|
| POST | `/api/v1/auth/login` | 无 | 用户登录 | v1.1 |
| POST | `/api/v1/auth/logout` | JWT | 用户登出 | v1.1 |
| GET | `/api/v1/auth/profile` | JWT | 获取当前用户信息 | v1.1 |
| POST | `/api/v1/sms/report` | device_id | App上报短信 | v1.0 |
| GET | `/api/v1/sms` | JWT | 短信列表 | v1.0 |
| GET | `/api/v1/sms/:id` | JWT | 短信详情 | v1.0 |
| DELETE | `/api/v1/sms/:id` | JWT | 逻辑删除短信 | v1.0 |
| GET | `/api/v1/trades` | JWT | 交易记录列表 | v1.0 |
| POST | `/api/v1/trades` | JWT | 手动创建交易 | v1.0 |
| PUT | `/api/v1/trades/:id` | JWT | 修改交易记录 | v1.0 |
| DELETE | `/api/v1/trades/:id` | JWT | 逻辑删除交易 | v1.0 |
| GET | `/api/v1/holdings` | JWT | 当前持仓 | v1.0 |
| GET | `/api/v1/holdings/:stockCode` | JWT | 单只股票持仓 | v1.0 |
| GET | `/api/v1/signals` | JWT | 信号列表 | v1.0 |
| PUT | `/api/v1/signals/:id/trigger` | JWT | 触发信号 | v1.0 |
| GET | `/api/v1/signalSources` | JWT | 信号来源列表 | v1.0 |
| POST | `/api/v1/signalSources` | JWT | 新增信号来源 | v1.0 |
| PUT | `/api/v1/signalSources/:id` | JWT | 修改信号来源 | v1.0 |
| DELETE | `/api/v1/signalSources/:id` | JWT | 删除信号来源 | v1.0 |
| GET | `/api/v1/weeklyPlans` | JWT | 周计划列表 | v1.1 |
| POST | `/api/v1/weeklyPlans` | JWT | 创建周计划 | v1.1 |
| PUT | `/api/v1/weeklyPlans/:id` | JWT | 编辑周计划 | v1.1 |
| DELETE | `/api/v1/weeklyPlans/:id` | JWT | 删除周计划 | v1.1 |
| PATCH | `/api/v1/weeklyPlans/:id/status` | JWT | 更新周计划状态 | v1.1 |
| GET | `/api/v1/watchlist` | JWT | 关注列表 | v1.1 |
| POST | `/api/v1/watchlist` | JWT | 添加关注 | v1.1 |
| PUT | `/api/v1/watchlist/:id` | JWT | 编辑关注 | v1.1 |
| DELETE | `/api/v1/watchlist/:id` | JWT | 删除关注 | v1.1 |
| POST | `/api/v1/watchlist/:id/promote` | JWT | 关注转持有 | v1.1 |
| GET | `/api/v1/dashboard/holdings` | JWT | 首页持仓 | v1.1 |
| GET | `/api/v1/dashboard/trades/today` | JWT | 当天交易 | v1.1 |
| GET | `/api/v1/dashboard/weeklyPlans` | JWT | 首页周计划 | v1.1 |
| GET | `/api/v1/dashboard/summary` | JWT | 仪表盘聚合 | v1.1 |
| GET | `/api/v1/channels/grouped` | JWT | 频道分组 | v1.1 |
| GET | `/api/v1/investment/events` | JWT | 关注事件列表（含关联股票 stocks） | v1.x |
| POST | `/api/v1/investment/events` | JWT | 创建关注事件（支持 stockCodes 手动关联） | v1.x |
| GET | `/api/v1/investment/events/:id` | JWT | 关注事件详情（含关联股票 stocks） | v1.x |
| PUT | `/api/v1/investment/events/:id` | JWT | 更新关注事件（支持 stockCodes 手动关联） | v1.x |
| DELETE | `/api/v1/investment/events/:id` | JWT | 删除关注事件 | v1.x |
| POST | `/api/v1/investment/events/:id/ai-eval` | JWT | 触发事件 AI 评估（完成后自动同步受影响股票为关联） | v1.x |
| GET | `/api/v1/investment/events/by-stock/:stockCode` | JWT | 按股票代码查关联事件（个人复盘展示事件最新进展） | v1.x |
| GET | `/api/health` | 无 | 健康检查 | v1.0 |

---

## 13. 投资关注事件模块（v1.x）

> 事件与股票（含 ETF/可转债）建立持久化关联：手动选择（`stockCodes`）+ AI 评估自动同步（`affectedStocks`）。
> 关联表 `investment_event_stocks`（source：MANUAL 手动 / AI 自动）。

### 13.1 GET /api/v1/investment/events — 关注事件分页列表

查询参数：`page` / `pageSize` / `keyword` / `status` / `level` / `aiEvalStatus`
响应 `list[]` 每项额外含 `stocks`（关联股票数组：`stockCode` / `stockName` / `impact` / `reason` / `source`）。

### 13.2 POST /api/v1/investment/events — 创建关注事件

```json
{
  "title": "事件标题（必填）",
  "occurredAt": "2026-08-14 09:30:00（必填）",
  "level": "HIGH|MEDIUM|LOW",
  "content": "事件详情（选填）",
  "note": "备注（选填）",
  "stockCodes": [{ "stockCode": "600519", "stockName": "贵州茅台" }]
}
```
创建后自动异步触发 AI 评估。

### 13.3 PUT /api/v1/investment/events/:id — 更新关注事件

字段同创建；`stockCodes` 传**完整手动关联列表**（全量覆盖 MANUAL 关联，传 `[]` 表示清空手动关联；AI 关联不受影响）。

### 13.4 POST /api/v1/investment/events/:id/ai-eval — 触发 AI 评估

评估完成后自动将 `affectedStocks` 同步为事件关联（source=AI，追加不覆盖手动关联）。

### 13.5 GET /api/v1/investment/events/by-stock/:stockCode — 按股票代码查关联事件

> 个人复盘「每股关联事件卡片 / 总览区」数据源，须登录，路径参数为 6 位证券代码（股票/ETF/可转债均可）。

```json
[
  {
    "id": 1,
    "title": "事件标题",
    "level": "HIGH",
    "status": "FOLLOWING",
    "aiEvalStatus": "AI_DONE",
    "aiSuggest": "AI 建议摘要",
    "evaluatedAt": "2026-08-14T10:00:00.000Z",
    "followedAt": "2026-08-14T09:00:00.000Z",
    "impact": "利好",
    "linkSource": "MANUAL"
  }
]
```

---

> **默认登录账号**：`admin` / `admin123`
