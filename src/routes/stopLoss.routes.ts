import { Hono } from 'hono';
import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { stopLossService } from '../services/stopLoss.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { SaveStopLossDto } from '../types/index.js';

/**
 * 止损配置路由（含警戒线/撤离线）
 */
export function registerStopLossRoutes(app: Hono) {
  const route = new Hono();

  route.get('/:stockCode', async (c: Context) => {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const config = await stopLossService.getConfig(userId, stockCode);
      return c.json(success(config || null));
    } catch (error: any) {
      logger.error('获取止损配置失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  });

  route.put('/:stockCode', async (c: Context) => {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json<SaveStopLossDto>();
      const config = await stopLossService.saveConfig(userId, { ...body, stockCode });
      return c.json(success(config, '保存成功'));
    } catch (error: any) {
      logger.error('保存止损配置失败:', error.message);
      return c.json(fail(5000, '保存失败'));
    }
  });

  app.route('/api/v1/stop-loss-config', route);
}
