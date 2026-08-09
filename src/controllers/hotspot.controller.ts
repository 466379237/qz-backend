import { Context } from 'hono';
import { hotspotService } from '../services/hotspot.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 热点风向控制器
 */
export const hotspotController = {
  /** POST /api/v1/investment/hotspots/ai-query */
  async aiQuery(c: Context) {
    try {
      const body = await c.req.json().catch(() => ({}));
      const period = body?.period;
      if (period && !['today', 'week', 'month'].includes(period)) {
        return c.json(fail(1001, 'period 仅支持 today / week / month'));
      }
      const data = await hotspotService.query({
        period,
        question: body?.question,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('热点风向 AI 查询失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      // 业务配置类错误用 4001，便于前端展示
      const code = /未配置|已停用|不存在|请在常用|请先/.test(msg) ? 4001 : 5000;
      return c.json(fail(code, msg));
    }
  },
};
