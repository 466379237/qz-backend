import { Context } from 'hono';
import { preTradeReviewService, PreTradeReviewError } from '../services/preTradeReview.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 交易前复习控制器（登录用户）
 * 状态查询与已读确认的用户 id 一律取 JWT，不接受请求体传入
 */
export const preTradeReviewController = {
  /** GET /api/v1/pre-trade-reviews/status */
  async status(c: Context) {
    try {
      const user = c.get('user');
      if (!user?.id) return c.json(fail(1003, '未授权，请先登录'));

      const data = await preTradeReviewService.getStatus(Number(user.id));
      // 状态随时段/版本变化，禁止任何中间层缓存
      c.header('Cache-Control', 'no-store');
      return c.json(success(data));
    } catch (error: any) {
      logger.error('[pre-trade-review] 查询复习状态失败:', error?.message || error);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/pre-trade-reviews/read */
  async read(c: Context) {
    try {
      const user = c.get('user');
      if (!user?.id) return c.json(fail(1003, '未授权，请先登录'));

      let body: any;
      try {
        body = await c.req.json();
      } catch {
        return c.json(fail(1001, '请求体必须为合法 JSON'));
      }

      const data = await preTradeReviewService.markRead(Number(user.id), body);
      return c.json(success(data, '已记录'));
    } catch (error: any) {
      if (error instanceof PreTradeReviewError) {
        return c.json(fail(error.code, error.message));
      }
      logger.error('[pre-trade-review] 记录复习已读失败:', error?.message || error);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/pre-trade-reviews/items（所有登录用户只读） */
  async listItems(c: Context) {
    try {
      const user = c.get('user');
      if (!user?.id) return c.json(fail(1003, '未授权，请先登录'));

      const rawCategory = c.req.query('category');
      if (rawCategory && rawCategory !== 'LESSON' && rawCategory !== 'RULE') {
        return c.json(fail(1001, 'category 必须为 LESSON 或 RULE'));
      }

      const rawEnabled = c.req.query('enabled');
      let enabled: boolean | undefined;
      if (rawEnabled === 'true' || rawEnabled === '1') enabled = true;
      else if (rawEnabled === 'false' || rawEnabled === '0') enabled = false;
      else if (rawEnabled) return c.json(fail(1001, 'enabled 必须为 true/false'));

      const data = await preTradeReviewService.listItems({
        page: Number(c.req.query('page')) || 1,
        pageSize: Number(c.req.query('pageSize')) || 20,
        category: rawCategory as 'LESSON' | 'RULE' | undefined,
        enabled,
        keyword: c.req.query('keyword') ?? '',
      });
      c.header('Cache-Control', 'no-store');
      return c.json(success(data));
    } catch (error: any) {
      logger.error('[pre-trade-review] 查询维护列表失败:', error?.message || error);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/pre-trade-reviews/items（SUPER_ADMIN） */
  async createItem(c: Context) {
    return handleWrite(c, async (userId) => preTradeReviewService.createItem(userId, await c.req.json()));
  },

  /** PUT /api/v1/pre-trade-reviews/items/:id（SUPER_ADMIN） */
  async updateItem(c: Context) {
    return handleWrite(c, async (userId) => {
      const id = parseId(c.req.param('id'));
      return preTradeReviewService.updateItem(userId, id, await c.req.json());
    });
  },

  /** PATCH /api/v1/pre-trade-reviews/items/:id/toggle（SUPER_ADMIN） */
  async toggleItem(c: Context) {
    return handleWrite(c, async (userId) => {
      const id = parseId(c.req.param('id'));
      return preTradeReviewService.toggleItem(userId, id);
    });
  },

  /** DELETE /api/v1/pre-trade-reviews/items/:id（SUPER_ADMIN） */
  async deleteItem(c: Context) {
    return handleWrite(c, async (userId) => {
      const id = parseId(c.req.param('id'));
      return preTradeReviewService.deleteItem(userId, id);
    });
  },
};

function parseId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new PreTradeReviewError(1001, 'id 必须为正整数');
  return id;
}

/** 写接口统一错误映射：业务错误原样返回，其余 5000 */
async function handleWrite(c: Context, action: (userId: number) => Promise<unknown>) {
  try {
    const user = c.get('user');
    if (!user?.id) return c.json(fail(1003, '未授权，请先登录'));
    const data = await action(Number(user.id));
    return c.json(success(data));
  } catch (error: any) {
    if (error instanceof PreTradeReviewError) {
      return c.json(fail(error.code, error.message));
    }
    if (error instanceof SyntaxError) {
      return c.json(fail(1001, '请求体必须为合法 JSON'));
    }
    logger.error('[pre-trade-review] 维护写操作失败:', error?.message || error);
    return c.json(fail(5000, '服务器内部错误'));
  }
}
