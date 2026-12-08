import { Hono } from 'hono';

// 导入 v1.0 路由注册函数
import { registerTradeRoutes } from './trade.routes.js';
import { registerHoldingRoutes } from './holding.routes.js';
import { registerConfigRoutes } from './config.routes.js';

// 导入 v1.1 增量路由注册函数
import { registerAuthRoutes } from './auth.routes.js';
import { registerUserRoutes } from './user.routes.js';
import { registerWeeklyPlanRoutes } from './weeklyPlan.routes.js';
import { registerDashboardRoutes } from './dashboard.routes.js';

// 导入 v1.2 系统配置和数据字典路由注册函数
import { registerSysConfigRoutes } from './sysConfig.routes.js';
import { registerDataDictRoutes } from './dataDict.routes.js';

// 导入 v1.3 止损配置路由注册函数
import { registerStopLossRoutes } from './stopLoss.routes.js';

// 导入日历事件路由注册函数
import { registerCalendarEventRoutes } from './calendarEvent.routes.js';

// 导入交易日历路由注册函数
import { registerTradingCalendarRoutes } from './tradingCalendar.routes.js';

// 导入股池路由注册函数
import { registerStockPoolRoutes } from './stockPool.routes.js';

// 导入复盘管理路由注册函数
import { registerReviewRoutes } from './review.routes.js';
// 导入复盘创建页截图识别路由（只识别，不写业务数据）
import { registerReviewImageImportRoutes } from './reviewImageImport.routes.js';

// 导入计划模板路由注册函数
import { registerPlanTemplateRoutes } from './planTemplate.routes.js';

// 导入定时计划路由注册函数
import { registerScheduledPlanRoutes } from './scheduledPlan.routes.js';

// 导入关注列表路由注册函数
import { registerWatchlistRoutes } from './watchlist.routes.js';

// 导入 AI 技能路由注册函数
import { registerAiSkillsRoutes } from './aiSkills.routes.js';

// 导入 AI 大模型配置路由注册函数
import { registerAiModelsRoutes } from './aiModel.routes.js';

// 导入 智能体路由注册函数
import { registerAiModesRoutes } from './aiMode.routes.js';

// 导入操作记录路由注册函数
import { registerOperationRecordRoutes } from './operationRecord.routes.js';

// 导入热点风向路由注册函数
import { registerHotspotRoutes } from './hotspot.routes.js';

// 导入股票测评路由注册函数
import { registerStockEvalRoutes } from './stockEval.routes.js';

// 导入概念板块路由注册函数
import { registerConceptBoardRoutes } from './conceptBoard.routes.js';

// 导入本月投资板块路由注册函数
import { registerMonthlySectorRoutes } from './monthlySector.routes.js';

// 导入投资关注事件路由注册函数
import { registerInvestmentEventRoutes } from './investmentEvent.routes.js';

// 导入渠道商管理路由注册函数
import { registerChannelRoutes } from './channel.routes.js';

// 导入股票查询（代码/名称互查）路由注册函数
import { registerStockLookupRoutes } from './stockLookup.routes.js';

// 导入股票近3天公告/重要资讯路由注册函数
import { registerStockNewsRoutes } from './stockNews.routes.js';

// 导入首页聚合数据路由注册函数
import { registerHomeRoutes } from './home.routes.js';

// 导入首页网格交易监控路由注册函数
import { registerGridTradingMonitorRoutes } from './gridTradingMonitor.routes.js';

// 导入股池跨账户同步路由注册函数
import { registerStockPoolSyncRoutes } from './stockPoolSync.routes.js';

// 导入战法管理路由注册函数
import { registerStrategyRoutes } from './strategy.routes.js';

// 导入东方财富自选管理路由注册函数
import { registerMxSelfSelectRoutes } from './mxSelfSelect.routes.js';

// 导入备忘录路由注册函数
import { registerMemosRoutes } from './memos.routes.js';

// 导入周复盘路由注册函数
import { registerWeeklyReviewRoutes } from './weeklyReview.routes.js';
// 导入 AI 工作流只读工具注册表路由注册函数
import { registerAiToolRoutes } from './aiTool.routes.js';
// 导入 AI 工作流灰度配置路由注册函数
import { registerAiWorkflowRoutes } from './aiWorkflow.routes.js';
// 导入提示词资产库路由注册函数（C-F）
import { registerAiPromptRoutes } from './aiPrompt.routes.js';

// 导入 AI 执行监控路由注册函数
import { registerAiMonitorRoutes } from './aiMonitor.routes.js';
// 导入 AI 聊天路由注册函数
import { registerChatRoutes } from './chat.routes.js';
import { registerAnalyticsRoutes } from './analytics.routes.js';
import { registerTrackRoutes } from './track.routes.js';
// 导入日内做T 路由注册函数
import { registerDoTRoutes } from './doT.routes.js';
// 导入交易前复习路由注册函数
import { registerPreTradeReviewRoutes } from './preTradeReview.routes.js';
// 导入 RAG 个人知识库路由注册函数
import { registerRagRoutes } from './rag.routes.js';
// 导入行情数据源管理路由注册函数（/api/v1/data-sources）
import { registerDataSourceRoutes } from './dataSource.routes.js';
// 股票股感训练路由注册函数（/api/v1/training）
import { registerTrainingRoutes } from './training.routes.js';
// 导入买入计划 / 基数路由注册函数（/api/v1/buy-plans）
import { registerBuyPlanRoutes } from './buyPlan.routes.js';
// 导入违纪记录路由注册函数（/api/v1/discipline）
import { registerDisciplineRoutes } from './discipline.routes.js';

/**
 * 路由汇总注册
 * v1.0基础路由 + v1.1增量路由
 * 所有业务路由通过authMiddleware进行JWT校验
 */
export function registerRoutes(app: Hono) {
  // JWT 认证中间件已上移到 app.ts 全局注册（必须先于 rateLimiter），此处不再重复注册

  // v1.0 基础模块路由
  registerTradeRoutes(app);
  registerHoldingRoutes(app);
  registerConfigRoutes(app);

  // v1.1 增量模块路由
  registerAuthRoutes(app);
  registerUserRoutes(app);
  registerWeeklyPlanRoutes(app);
  registerDashboardRoutes(app);

  // v1.2 系统配置和数据字典
  registerSysConfigRoutes(app);
  registerDataDictRoutes(app);

  // v1.3 止损配置（含警戒线/撤离线）
  registerStopLossRoutes(app);

  // 日历事件
  registerCalendarEventRoutes(app);

  // 交易日历（最近交易日）
  registerTradingCalendarRoutes(app);

  // 股池管理
  registerStockPoolRoutes(app);

  // 复盘管理
  registerReviewRoutes(app);
  // 复盘创建页截图识别（独立前缀，避免 /reviews/:id 参数路由吞路径）
  registerReviewImageImportRoutes(app);

  // 计划模板管理
  registerPlanTemplateRoutes(app);

  // 定时计划
  registerScheduledPlanRoutes(app);

  // 关注列表管理
  registerWatchlistRoutes(app);

  // AI 技能管理（含版本管理）
  registerAiSkillsRoutes(app);

  // AI 大模型配置管理（多模型）
  registerAiModelsRoutes(app);

  // 智能体（大模型 + Skills 调试台）
  registerAiModesRoutes(app);

  // 操作记录（券商成交明细导入存档）
  registerOperationRecordRoutes(app);

  // 热点风向
  registerHotspotRoutes(app);

  // 股票测评（关注股票）
  registerStockEvalRoutes(app);

  // 概念板块库
  registerConceptBoardRoutes(app);

  // 本月投资板块
  registerMonthlySectorRoutes(app);

  // 投资关注事件
  registerInvestmentEventRoutes(app);

  // 渠道商管理
  registerChannelRoutes(app);

  // 股票查询（代码/名称互查）
  registerStockLookupRoutes(app);

  // 股票近3天公告 / 重要资讯
  registerStockNewsRoutes(app);

  // 首页聚合数据
  registerHomeRoutes(app);

  // 首页网格交易监控
  registerGridTradingMonitorRoutes(app);

  // 股池跨账户同步（仅 SUPER_ADMIN）
  registerStockPoolSyncRoutes(app);

  // 战法管理（投资意向模块）
  registerStrategyRoutes(app);

  // 东方财富自选管理（公共接口）
  registerMxSelfSelectRoutes(app);

  // 备忘录
  registerMemosRoutes(app);

  // 周复盘（复盘管理 - 周复盘子模块）
  registerWeeklyReviewRoutes(app);

  // AI 工作流只读工具注册表（/api/v1/ai/tools）
  registerAiToolRoutes(app);

  // AI 工作流灰度/执行参数配置（/api/v1/ai-workflows/configs）
  registerAiWorkflowRoutes(app);

  // 提示词资产库（/api/v1/ai-prompts）
  registerAiPromptRoutes(app);

  // AI 执行监控（/api/v1/ai-monitor：总览/工作流执行/智能体执行/技能使用）
  registerAiMonitorRoutes(app);

  // AI 聊天窗口
  registerChatRoutes(app);

  // 使用分析（仅白名单账号，见 .env 的 ANALYTICS_ALLOWED_USERS）
  registerAnalyticsRoutes(app);

  // 前端埋点上报（匿名，需在 authMiddleware 白名单中放行 /api/v1/track/batch）
  registerTrackRoutes(app);

  // 日内做T（P0：记录 + 算价 + 列表闭环）
  registerDoTRoutes(app);

  // 交易前复习（状态 / 已读确认）
  registerPreTradeReviewRoutes(app);

  // RAG 个人知识库（配置 / 文档 / 分块 / 检索测试）
  registerRagRoutes(app);

  // 行情数据源管理（页面负责增删启停；工作流只负责顺序）
  registerDataSourceRoutes(app);

  // 买入计划 / 基数（个人复盘：检测 + 登记 + 提醒）
  registerBuyPlanRoutes(app);

  // 违纪记录（P0：只提醒，不阻断复盘）
  registerDisciplineRoutes(app);

  // 股票股感训练（服务端撮合 + 五表落库，只下发已揭晓行情）
  registerTrainingRoutes(app);
}
