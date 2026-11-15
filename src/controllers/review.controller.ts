import { Context } from 'hono';
import { eq, and, isNull } from 'drizzle-orm';
import { getCurrentUserId } from '../utils/auth.js';
import { reviewService } from '../modules/data-analysis/providers/business/review.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getDb } from '../config/database.js';
import { reviewRecords } from '../db/schema.js';

/** 根据 uuid 查找 review_records 的内部 id（限定当前用户） */
async function getReviewIdByUuid(userId: number, uuid: string): Promise<number> {
  const db = getDb();
  const result = await db
    .select({ id: reviewRecords.id })
    .from(reviewRecords)
    .where(and(
      eq(reviewRecords.uuid, uuid),
      eq(reviewRecords.userId, userId),
      isNull(reviewRecords.deletedAt)
    ))
    .limit(1);
  if (!result[0]) throw new Error('复盘记录不存在');
  return result[0].id;
}

/**
 * 复盘管理控制器
 */
export const reviewController = {
  async getReviewList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await reviewService.getReviewList(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 10,
        status: query.status,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询复盘列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getReviewDetail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.getReviewById(userId, id);
      if (!result) {
        return c.json(fail(1005, '复盘记录不存在'));
      }
      return c.json(success(result));
    } catch (error: any) {
      logger.error('获取复盘详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { title, reviewTime, content, note, batchId, overallFeeling, positionPercent } = body;

      if (!title) return c.json(fail(1001, '标题不能为空'));

      const result = await reviewService.createReview(userId, {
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

  async updateReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await reviewService.getReviewById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.updateReview(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async completePersonalReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { personalReviews } = body;

      const existing = await reviewService.getReviewById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.completePersonalReview(userId, id, { personalReviews: personalReviews || [] });
      return c.json(success(result, '个人复盘已完成'));
    } catch (error: any) {
      logger.error('完成个人复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateHoldingNote(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const holdingId = parseInt(c.req.param('holdingId'));
      const body = await c.req.json();
      const { personalNote } = body;

      const result = await reviewService.updateHoldingNote(userId, holdingId, personalNote || '');
      return c.json(success(result, '笔记已保存'));
    } catch (error: any) {
      logger.error('更新笔记失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.deleteReview(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除复盘失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async completeReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const existing = await reviewService.getReviewById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.completeReview(userId, id);
      return c.json(success(result, 'AI复盘完成'));
    } catch (error: any) {
      const msg = error.message || '服务器内部错误';
      logger.error('AI复盘失败:', msg);
      // 业务可恢复错误（解析/截断/未配置）返回可读文案，供前端重试按钮展示
      if (
        msg.includes('截断') ||
        msg.includes('解析') ||
        msg.includes('AI') ||
        msg.includes('未配置') ||
        msg.includes('模型') ||
        msg.includes('JSON') ||
        msg.includes('持仓')
      ) {
        return c.json(fail(1001, msg));
      }
      return c.json(fail(5000, msg));
    }
  },

  async runHoldingAi(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const holdingId = parseInt(c.req.param('holdingId'));
      if (!holdingId) {
        return c.json(fail(1005, '持股 ID 无效'));
      }
      const existing = await reviewService.getReviewById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.runSingleHoldingAi(userId, id, holdingId);
      return c.json(success(result, '该股AI分析完成'));
    } catch (error: any) {
      const msg = error.message || '服务器内部错误';
      logger.error('单股AI分析失败:', msg);
      // 业务可恢复错误（解析/截断/未配置）返回可读文案，供前端按钮提示
      if (
        msg.includes('截断') ||
        msg.includes('解析') ||
        msg.includes('AI') ||
        msg.includes('未配置') ||
        msg.includes('模型') ||
        msg.includes('JSON') ||
        msg.includes('持股')
      ) {
        return c.json(fail(1001, msg));
      }
      return c.json(fail(5000, msg));
    }
  },

  /**
   * 保存单股 AI 分析结果到复盘记录
   * 分析本身由前端统一走测评接口 ai-query（只读），此处仅把解析结果写回 aiReviewResult.stocks
   */
  async saveHoldingAiResult(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const holdingId = parseInt(c.req.param('holdingId'));
      if (!holdingId) {
        return c.json(fail(1005, '持股 ID 无效'));
      }
      const body = await c.req.json().catch(() => ({}));
      const stock = body?.stock || null;
      if (!stock || typeof stock !== 'object' || !String(stock.code || '').trim()) {
        return c.json(fail(1001, 'AI 结果缺少股票代码，无法保存'));
      }

      const result = await reviewService.saveHoldingAiResult(userId, id, holdingId, stock);
      return c.json(success(result, '该股AI分析已保存'));
    } catch (error: any) {
      const msg = error.message || '服务器内部错误';
      logger.error('保存单股AI分析结果失败:', msg);
      if (msg.includes('复盘') || msg.includes('持股') || msg.includes('股票代码')) {
        return c.json(fail(1005, msg));
      }
      return c.json(fail(5000, msg));
    }
  },

  async saveHoldingReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const holdingId = parseInt(c.req.param('holdingId'));
      const body = await c.req.json();
      const {
        personalNote,
        gridTier, warningPrice, withdrawalPrice,
        dkStatus, bollStatus, skdjStatus, macdStatus, volumeStatus,
        // 股票来源 + 渠道商参考 3 字段（保存个人复盘时以本次值固化到 review_holdings）
        stockSource, channelBuyRange, channelStopLossRange, channelPosition,
        // 暂存模式：落库但不将复盘状态标记为 DRAFT（个人复盘「暂存」按钮使用）
        staged,
      } = body;

      const metrics = {
        gridTier,
        warningPrice: warningPrice != null ? Number(warningPrice) : undefined,
        withdrawalPrice: withdrawalPrice != null ? Number(withdrawalPrice) : undefined,
        dkStatus,
        bollStatus,
        skdjStatus,
        macdStatus,
        volumeStatus,
        stockSource,
        channelBuyRange,
        channelStopLossRange,
        channelPosition,
      };

      const result = await reviewService.saveHoldingReview(userId, holdingId, personalNote || '', metrics, staged === true);
      return c.json(success(result, '已保存'));
    } catch (error: any) {
      logger.error('保存个人复盘笔记失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async batchCompleteHoldings(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const existing = await reviewService.getReviewById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '复盘记录不存在'));
      }

      const result = await reviewService.batchCompleteHoldings(userId, id);
      return c.json(success(result, '所有持股复盘已完成'));
    } catch (error: any) {
      logger.error('批量完成持股复盘失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async getPreviousHoldingReview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.query('stockCode');
      const excludeReviewId = parseInt(c.req.query('excludeReviewId') || '');

      if (!stockCode || !excludeReviewId) {
        return c.json(fail(1001, '缺少参数 stockCode 或 excludeReviewId'));
      }

      const result = await reviewService.getPreviousHoldingReview(userId, stockCode, excludeReviewId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询上一条复盘记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getPreviousHoldingReviewList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.query('stockCode');
      const excludeReviewId = parseInt(c.req.query('excludeReviewId') || '');

      if (!stockCode || !excludeReviewId) {
        return c.json(fail(1001, '缺少参数 stockCode 或 excludeReviewId'));
      }

      const result = await reviewService.getPreviousHoldingReviewList(userId, stockCode, excludeReviewId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询历史复盘记录列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getWatchlistPurchaseCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.getWatchlistPurchaseCheck(userId, id);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('获取关注股购入检查失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async getStopLossWatchAnalysis(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.getStopLossWatchAnalysis(userId, id);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('获取止损破位38战法分析失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async runWatchlistPurchaseCheckAi(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.runWatchlistPurchaseCheckAi(userId, id);
      return c.json(success(result, '关注股购入检查 AI 已完成'));
    } catch (error: any) {
      logger.error('关注股购入检查 AI 失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async saveWatchlistPurchaseCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await reviewService.saveWatchlistPurchaseCheckDecisions(userId, id, body || {});
      return c.json(success(result, '已保存'));
    } catch (error: any) {
      logger.error('保存关注股购入检查失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async getChannelHoldingCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      // refresh=1：新增股票后强制重建候选并合并（保留已有 AI/人工结果）
      const refresh = String(c.req.query('refresh') || '') === '1';
      const result = await reviewService.getChannelHoldingCheck(userId, id, refresh);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('获取渠道商持仓检查失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async runChannelHoldingCheckAi(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await reviewService.runChannelHoldingCheckAi(userId, id);
      return c.json(success(result, '渠道商持仓检查 AI 已完成'));
    } catch (error: any) {
      logger.error('渠道商持仓检查 AI 失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async saveChannelHoldingCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await reviewService.saveChannelHoldingCheckDecisions(userId, id, body || {});
      return c.json(success(result, '已保存'));
    } catch (error: any) {
      logger.error('保存渠道商持仓检查失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async getMaDiffHistory(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.query('code') || '');
      const limit = parseInt(String(c.req.query('limit') || '60'), 10) || 60;
      if (!stockCode) return c.json(fail(1001, '缺少参数 code'));
      const result = await reviewService.getMaDiffHistory(userId, stockCode, limit);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询MA3/MA8相差值历史失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
