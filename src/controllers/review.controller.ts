import { Context } from 'hono';
import { eq, and, isNull } from 'drizzle-orm';
import { getCurrentUserId } from '../utils/auth.js';
import { reviewService } from '../modules/data-analysis/providers/business/review.provider.js';
import { activeEtfService } from '../modules/data-analysis/providers/business/activeEtf.provider.js';
import { holdingReconcileService } from '../services/holdingReconcile.service.js';
import { strategyV9Service } from '../services/strategyV9.service.js';
import { techPatternPanelService } from '../services/techPatternPanel.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getDb } from '../config/database.js';
import { reviewRecords } from '../db/schema.js';
import { investmentEventReviewService } from '../services/investmentEventReview.service.js';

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
      // 已确认的新股/新债代码（无 K 线时用快照价计入），非法值过滤掉
      const newListingCodes = Array.isArray(body.newListingCodes)
        ? body.newListingCodes.map((c: any) => String(c).trim()).filter((c: string) => /^\d{6}$/.test(c))
        : undefined;

      if (!title) return c.json(fail(1001, '标题不能为空'));

      const result = await reviewService.createReview(userId, {
        title,
        reviewTime,
        content,
        note,
        batchId,
        overallFeeling,
        positionPercent,
        newListingCodes,
      });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      // 无行情证券（新股/新债）→ 4093 + 缺失清单，前端确认后带 newListingCodes 重试
      if (error?.code === 4093) {
        return c.json(fail(4093, error.message || '存在无行情证券，请确认是否新股/新债', error.data));
      }
      logger.error('创建复盘失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** GET /api/v1/reviews/:id/event-context?view=AS_OF|LATEST */
  async getEventContext(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const view = String(c.req.query('view') || 'AS_OF').toUpperCase();
      if (!['AS_OF', 'LATEST'].includes(view)) {
        return c.json(fail(1001, 'view 参数无效（需 AS_OF 或 LATEST）'));
      }
      const context = await investmentEventReviewService.getContext(userId, id, view);
      if (!context) return c.json(fail(1005, '复盘记录不存在'));
      return c.json(success(context));
    } catch (error: any) {
      logger.error('获取复盘事件上下文失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/reviews/:id/event-scope */
  async saveEventScope(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const body = await c.req.json();
      const manualSectors = Array.isArray(body?.manualSectors) ? body.manualSectors : [];
      const saved = await investmentEventReviewService.saveManualScope(userId, id, manualSectors);
      if (!saved) return c.json(fail(1005, '复盘记录不存在'));
      const context = await investmentEventReviewService.getContext(userId, id, 'AS_OF');
      return c.json(success({ manualSectors: saved.manualSectors, context }, '事件范围已保存'));
    } catch (error: any) {
      const msg = error?.message || '服务器内部错误';
      logger.warn('保存复盘事件范围失败:', msg);
      if (/格式|最多/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** POST /api/v1/reviews/:id/event-context/screen */
  async screenEventContext(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const body = await c.req.json().catch(() => ({}));
      const view = String(body?.view || 'AS_OF').toUpperCase();
      if (!['AS_OF', 'LATEST'].includes(view)) {
        return c.json(fail(1001, 'view 参数无效（需 AS_OF 或 LATEST）'));
      }
      let aiConfig: { modeId: number; modelId: number };
      try {
        aiConfig = await reviewService.resolveReviewAiConfig();
      } catch (cfgError: any) {
        return c.json(fail(2001, cfgError?.message || '未配置复盘 AI 智能体/模型'));
      }
      const existing = await investmentEventReviewService.getContext(userId, id, view);
      if (!existing) return c.json(fail(1005, '复盘记录不存在'));
      const context = await investmentEventReviewService.screenAndSave(userId, id, view, aiConfig);
      if (!context) return c.json(fail(1005, '复盘记录不存在'));
      return c.json(success(context, '事件筛选完成'));
    } catch (error: any) {
      const msg = error?.message || '服务器内部错误';
      logger.error('复盘事件语义筛选失败:', msg);
      return c.json(fail(5000, msg));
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

      const force = ['1', 'true'].includes(String(c.req.query('force') || '').toLowerCase());
      const result = await reviewService.completeReview(userId, id, { force });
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

      const force = ['1', 'true'].includes(String(c.req.query('force') || '').toLowerCase());
      const result = await reviewService.runSingleHoldingAi(userId, id, holdingId, { force });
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
      const force = ['1', 'true'].includes(String(c.req.query('force') || '').toLowerCase());
      const result = await reviewService.runWatchlistPurchaseCheckAi(userId, id, { force });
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
      const force = ['1', 'true'].includes(String(c.req.query('force') || '').toLowerCase());
      const result = await reviewService.runChannelHoldingCheckAi(userId, id, { force });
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

  /**
   * 主动ETF检查结果（个人复盘第5环节）
   * 支持 ?uuid= 与数字 id；结果不存在时返回 null，由前端决定是否触发采集。
   * 行情易过期，仅在读取 DONE 结果时附加（不落库）；RUNNING 轮询不取行情。
   */
  async getActiveEtfCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await activeEtfService.getCheck(userId, id);
      const enriched = await activeEtfService.attachRealtimeQuotes(result);
      return c.json(success(enriched));
    } catch (error: any) {
      logger.error('获取主动ETF检查结果失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** 触发主动ETF采集（异步执行，立即返回 RUNNING；进行中重复触发返回 1009） */
  async runActiveEtfCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuidParam = c.req.query('uuid');
      const id = uuidParam
        ? await getReviewIdByUuid(userId, uuidParam)
        : parseInt(c.req.param('id'));
      const result = await activeEtfService.startReview(userId, id);
      if (result.alreadyRunning) {
        return c.json(fail(1009, '主动ETF采集进行中，请稍后刷新'));
      }
      return c.json(success(result, '主动ETF采集已启动'));
    } catch (error: any) {
      logger.error('触发主动ETF采集失败:', error.message);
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

  /**
   * 持仓做T对账检查（进入个股页自动调用）
   * 纯规则工作流，异步执行；失败返回结构化 error 由前端回退旧提示逻辑。
   */
  async runReconcileCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const stockCode = String(body?.stockCode || '').trim();
      const tradeDate = String(body?.tradeDate || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(1001, '日期格式应为 YYYY-MM-DD'));
      const result = await holdingReconcileService.runCheck({ userId, stockCode, tradeDate });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('持仓做T对账检查失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** 最近一次对账记录（页面标签/排查） */
  async getReconcileCheck(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.query('stockCode') || '').trim();
      const tradeDate = String(c.req.query('tradeDate') || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(1001, '日期格式应为 YYYY-MM-DD'));
      const record = await holdingReconcileService.getLatest(userId, stockCode, tradeDate);
      return c.json(success(record));
    } catch (error: any) {
      logger.error('获取持仓对账记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 三号战法 v9：按最新日K推进一次信号并落库（个人复盘个股页进入 / 切股时触发）
   * 只读建议：不自动下单、不改股池；同一信号日重复调用结果覆盖，幂等。
   * body: { stockCode, stockName?, params?: { initialStockValue?, ... }, reset?: boolean }
   */
  async runStrategyV9(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const stockCode = String(body?.stockCode || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      const rawParams = body?.params;
      const result = await strategyV9Service.run({
        userId,
        stockCode,
        stockName: typeof body?.stockName === 'string' ? body.stockName.slice(0, 32) : undefined,
        params: rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : undefined,
        reset: body?.reset === true,
      });
      return c.json(success(result));
    } catch (error: any) {
      // DrizzleQueryError.message 只有 SQL + 参数，真正原因在 cause；
      // 技术细节只进日志，前端统一显示可读文案，避免把表结构/参数暴露到页面。
      const cause = error?.cause;
      logger.error(`三号战法 v9 信号计算失败: ${cause?.message || error?.message || 'unknown'}`);
      return c.json(fail(5000, '信号计算失败，请稍后重试'));
    }
  },

  /** 三号战法 v9：最近一次落库的信号（只读查看，不重算）；带 limit 时返回最近 N 个信号日 */
  async getStrategyV9(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.query('stockCode') || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      const limit = c.req.query('limit');
      if (limit != null && limit !== '') {
        return c.json(success(await strategyV9Service.getHistory(userId, stockCode, Number(limit))));
      }
      const record = await strategyV9Service.getLatest(userId, stockCode);
      return c.json(success(record));
    } catch (error: any) {
      logger.error('获取三号战法 v9 信号失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 个人复盘个股页：主力行为（洗盘/破位）判定
   * 同一用户同一股票当天 15:00 后已成功过则直接复用，不再调 LLM；force=1 强制重算。
   */
  async runTechPattern(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const stockCode = String(body?.stockCode || c.req.query('stockCode') || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      const force = ['1', 'true'].includes(String(body?.force ?? c.req.query('force') ?? '').toLowerCase());
      const result = await techPatternPanelService.getPanelResult(userId, stockCode, force);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('主力行为判断失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },
};
