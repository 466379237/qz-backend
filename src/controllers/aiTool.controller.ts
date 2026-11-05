import { Context } from 'hono';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { aiToolService } from '../services/aiTool.service.js';

/**
 * 只读工具注册表控制器
 * 列表一律瘦投影（不含 url/method、不含 schema 大字段）；详情才带 input_schema。
 */
export const aiToolController = {
  /** GET /api/v1/ai/tools */
  async getList(c: Context) {
    try {
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const pageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const enabledRaw = c.req.query('aiEnabled');
      const aiEnabled = enabledRaw === '1' || enabledRaw === 'true'
        ? true
        : (enabledRaw === '0' || enabledRaw === 'false' ? false : undefined);

      const { list, total } = await aiToolService.getList({
        keyword: c.req.query('keyword') || undefined,
        toolGroup: c.req.query('toolGroup') || undefined,
        riskLevel: c.req.query('riskLevel') || undefined,
        status: c.req.query('status') || undefined,
        aiEnabled,
        page,
        pageSize,
      });
      return c.json(paginated(list, total, page, pageSize));
    } catch (error: any) {
      logger.error('查询 AI 工具列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai/tools/:key */
  async getDetail(c: Context) {
    try {
      const toolKey = String(c.req.param('key') ?? '').trim();
      if (!toolKey) return c.json(fail(1001, '工具标识不能为空'));
      const detail = await aiToolService.getDetail(toolKey);
      if (!detail) return c.json(fail(1005, '工具不存在'));
      return c.json(success(detail));
    } catch (error: any) {
      logger.error('查询 AI 工具详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
