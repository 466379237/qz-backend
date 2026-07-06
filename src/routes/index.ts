import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.middleware.js';

// 导入 v1.0 路由注册函数
import { registerSmsRoutes } from './sms.routes.js';
import { registerTradeRoutes } from './trade.routes.js';
import { registerSignalRoutes } from './signal.routes.js';
import { registerHoldingRoutes } from './holding.routes.js';
import { registerConfigRoutes } from './config.routes.js';

// 导入 v1.1 增量路由注册函数
import { registerAuthRoutes } from './auth.routes.js';
import { registerWeeklyPlanRoutes } from './weeklyPlan.routes.js';
import { registerWatchlistRoutes } from './watchlist.routes.js';
import { registerDashboardRoutes } from './dashboard.routes.js';

// 导入 v1.2 系统配置和数据字典路由注册函数
import { registerSysConfigRoutes } from './sysConfig.routes.js';
import { registerDataDictRoutes } from './dataDict.routes.js';

/**
 * 路由汇总注册
 * v1.0基础路由 + v1.1增量路由
 * 所有业务路由通过authMiddleware进行JWT校验
 */
export function registerRoutes(app: Hono) {
  // 应用 JWT 认证中间件（全局，白名单在中间件内处理）
  app.use('/api/v1/*', authMiddleware);

  // v1.0 基础模块路由
  registerSmsRoutes(app);
  registerTradeRoutes(app);
  registerSignalRoutes(app);
  registerHoldingRoutes(app);
  registerConfigRoutes(app);

  // v1.1 增量模块路由
  registerAuthRoutes(app);
  registerWeeklyPlanRoutes(app);
  registerWatchlistRoutes(app);
  registerDashboardRoutes(app);

  // v1.2 系统配置和数据字典
  registerSysConfigRoutes(app);
  registerDataDictRoutes(app);
}
