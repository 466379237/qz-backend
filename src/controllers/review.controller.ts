import { Context } from 'hono';
import { reviewService } from '../services/review.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { eq } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { reviewRecords } from '../db/schema.js';

/** 根据 uuid 查找 review_records 的内部 id */
async function getReviewIdByUuid(uuid: string): Promise<number> {
  const db = getDb();
  const result = await db
    .select({ id: reviewRecords.id })
    .from(reviewRecords)
    .where(eq(reviewRecords.uuid, uuid))
    .limit(1);
  if (!result[0]) throw new Error('复盘记录不存在');
  return result[0].id;
}

/**
 * 复盘管理控制器
 */
export const reviewController = {
  /**
   * GET /api/reviews
   * 查询复盘记录列表
   */
  async getReviewList(c: Context) {
    try {
      const query = c.req.query();
      const result = await reviewService.getReviewList({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        status: query.status,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询复盘列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/reviews/:id
   * 获取复盘详情
   */
  async getReviewDetail(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const result = await reviewService.getReviewById(id);
      if (!result) {
        return c.json(fail(1005, '复盘记录不存在'));
      }
      return c.json(success(result));
    } catch (error: any) {
      logger.error('获取复盘详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/reviews
   * 创建复盘记录（通过 batchId 从 holding_snapshots 读取数据）
   */
  async createReview(c: Context) {
    try {
      const body = await c.req.json();
      const { title, reviewTime, content, note, batchId, overallFeeling, positionPercent } = body;

      if (!title) return c.json(fail(1001, '标题不能为空'));

      const result = await reviewService.createReview({
        title,
        reviewTime,
        content,
        note,
        batchId,
        overallFeeling,
        positionPercent,
      });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建复盘失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * PUT /api/reviews/:id
   * 更新复盘记录
   */
  async updateReview(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const body = await c.req.json();

      const existing = await reviewService.getReviewById(id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.updateReview(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/reviews/:id/personal-complete
   * 完成个人复盘，保存所有笔记
   */
  async completePersonalReview(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const body = await c.req.json();
      const { personalReviews } = body;

      const existing = await reviewService.getReviewById(id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.completePersonalReview(id, { personalReviews: personalReviews || [] });
      return c.json(success(result, '个人复盘已完成'));
    } catch (error: any) {
      logger.error('完成个人复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/reviews/holdings/:holdingId/note
   * 更新持股明细笔记
   */
  async updateHoldingNote(c: Context) {
    try {
      const holdingId = parseInt(c.req.param('holdingId'));
      const body = await c.req.json();
      const { personalNote } = body;

      const result = await reviewService.updateHoldingNote(holdingId, personalNote || '');
      return c.json(success(result, '笔记已保存'));
    } catch (error: any) {
      logger.error('更新笔记失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/reviews/:id
   * 删除复盘记录
   */
  async deleteReview(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const result = await reviewService.deleteReview(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/reviews/:id/complete
   * 触发AI复盘完成
   */
  async completeReview(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const existing = await reviewService.getReviewById(id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.completeReview(id);
      return c.json(success(result, 'AI复盘完成'));
    } catch (error: any) {
      logger.error('AI复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/reviews/holdings/:holdingId/save-personal-review
   * 保存单只持股的个人复盘信息（笔记 + 标记为草稿 + 固化风控指标）
   */
  async saveHoldingReview(c: Context) {
    try {
      const holdingId = parseInt(c.req.param('holdingId'));
      const body = await c.req.json();
      const { personalNote, gridTier, warningPrice, withdrawalPrice, dkStatus, bollStatus } = body;

      // 从 stock_pool 实时数据固化的风控指标
      const metrics = {
        gridTier,
        warningPrice: warningPrice != null ? Number(warningPrice) : undefined,
        withdrawalPrice: withdrawalPrice != null ? Number(withdrawalPrice) : undefined,
        dkStatus,
        bollStatus,
      };

      const result = await reviewService.saveHoldingReview(holdingId, personalNote || '', metrics);
      return c.json(success(result, '已保存'));
    } catch (error: any) {
      logger.error('保存个人复盘笔记失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * PUT /api/reviews/:id/batch-complete-holdings
   * 批量完成所有持股复盘（DRAFT → COMPLETED）
   */
  async batchCompleteHoldings(c: Context) {
    try {
      const uuidParam = c.req.query('uuid');
let id: number;
if (uuidParam) {
  id = await getReviewIdByUuid(uuidParam);
} else {
  id = parseInt(c.req.param('id'));
}
      const existing = await reviewService.getReviewById(id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.batchCompleteHoldings(id);
      return c.json(success(result, '所有持股复盘已完成'));
    } catch (error: any) {
      logger.error('批量完成持股复盘失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * GET /api/reviews/previous-holding-review
   * 查询某只股票的上一条复盘记录（排除当前复盘）
   */
  async getPreviousHoldingReview(c: Context) {
    try {
      const stockCode = c.req.query('stockCode');
      const excludeReviewId = parseInt(c.req.query('excludeReviewId') || '');

      if (!stockCode || !excludeReviewId) {
        return c.json(fail(1001, '缺少参数 stockCode 或 excludeReviewId'));
      }

      const result = await reviewService.getPreviousHoldingReview(stockCode, excludeReviewId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询上一条复盘记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/reviews/previous-holding-review-list
   * 查询某只股票的全部历史复盘记录列表（排除当前复盘，按时间倒序）
   * 供个人复盘页「上一条记录」的时间下拉切换使用
   */
  async getPreviousHoldingReviewList(c: Context) {
    try {
      const stockCode = c.req.query('stockCode');
      const excludeReviewId = parseInt(c.req.query('excludeReviewId') || '');

      if (!stockCode || !excludeReviewId) {
        return c.json(fail(1001, '缺少参数 stockCode 或 excludeReviewId'));
      }

      const result = await reviewService.getPreviousHoldingReviewList(stockCode, excludeReviewId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询历史复盘记录列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
