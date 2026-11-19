import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { homeService } from '../services/home.service.js';
import { overseasMarketService } from '../services/overseasMarket.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 首页聚合数据控制器
 */
export const homeController = {
  /**
   * GET /api/v1/home/overview - 首页聚合数据（待办计划 + 持有中 + 来源占比 + 关注股票）
   */
  async getOverview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const overview = await homeService.getOverview(userId);
      return c.json(success(overview));
    } catch (error: any) {
      logger.error('查询首页聚合数据失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/v1/home/overseas-market - 外盘指数行情（韩/日/美/港）
   * 数据由工作流 market_overseas_index_v1 获取，服务侧 60s 缓存
   */
  async getOverseasMarket(c: Context) {
    try {
      const snapshot = await overseasMarketService.getSnapshot();
      return c.json(success(snapshot));
    } catch (error: any) {
      logger.error('查询外盘行情失败:', error.message);
      return c.json(fail(5000, '外盘行情加载失败'));
    }
  },
};
