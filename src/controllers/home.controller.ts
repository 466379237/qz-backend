import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { homeService } from '../services/home.service.js';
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
};
