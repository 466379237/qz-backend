/**
 * 交易日历路由（A 股交易日口径：周末 + 法定节假日休市）
 */
import { Hono } from 'hono';
import { latestTradingDay } from '../utils/tradingDays.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

export function registerTradingCalendarRoutes(app: Hono) {
  const tc = new Hono();

  // GET /api/v1/trading-calendar/latest?date=YYYY-MM-DD — 最近交易日（缺省取服务器本地今天）
  tc.get('/latest', (c) => {
    try {
      const date = c.req.query('date');
      return c.json(success({ date: latestTradingDay(date) }));
    } catch (error: any) {
      logger.error('计算最近交易日失败:', error.message);
      return c.json(fail(1001, error.message || '日期参数无效'));
    }
  });

  app.route('/api/v1/trading-calendar', tc);
}
