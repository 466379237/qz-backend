import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { stockPoolService } from '../services/stockPool.service.js';
import { activeEtfService } from '../modules/data-analysis/providers/business/activeEtf.provider.js';
import { tradingRoundService } from '../services/tradingRound.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 股池控制器
 */
export const stockPoolController = {
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await stockPoolService.getList(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 10,
        stockCode: query.stockCode,
        stockName: query.stockName,
        securityType: query.securityType,
        industry: query.industry,
        stockSource: query.stockSource,
        stockType: query.stockType,
        etfType: query.etfType,
        sortField: query.sortField,
        sortOrder: query.sortOrder,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 股池 ETF 类型映射（主动/被动，只读；供 ETF 页展示标记，10 分钟缓存） */
  async getEtfTypes(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const result = await activeEtfService.classifyPoolEtfs(userId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询 ETF 类型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.stockCode) return c.json(fail(1001, 'stockCode 不能为空'));
      if (!body.stockName) return c.json(fail(1001, 'stockName 不能为空'));

      const existing = await stockPoolService.getByStockCode(userId, body.stockCode);
      if (existing) return c.json(fail(4001, '该股票已在股池中'));

      const result = await stockPoolService.create(userId, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await stockPoolService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '股池记录不存在'));

      const result = await stockPoolService.update(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async delete(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));

      const existing = await stockPoolService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '股池记录不存在'));

      const result = await stockPoolService.delete(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 批量补齐板块：对板块为空的股票从东财拉取所属板块
   * 路由：POST /stockPool/backfill-sectors（需注册在 /:stockCode 之前）
   */
  async backfillSectors(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const result = await stockPoolService.backfillSectors(userId);
      return c.json(success(result, `补齐完成：${result.filled}/${result.checked}`));
    } catch (error: any) {
      logger.error('批量补齐板块失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getByStockCode(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getByStockCode(userId, stockCode);
      if (!result) return c.json(fail(1005, '股池记录不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询股池记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getLatestRoundRecords(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getLatestRoundRecords(userId, stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询当前轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getRoundRecords(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getRoundRecords(userId, stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createRoundRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json();
      if (!body.roundNumber && body.roundNumber !== 0) return c.json(fail(1001, 'roundNumber 不能为空'));

      const poolRecord = await stockPoolService.getByStockCode(userId, stockCode);
      const stockName = poolRecord?.stockName || '';

      const result = await stockPoolService.addRoundRecord(userId, stockCode, stockName, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateRoundRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await stockPoolService.updateRoundRecord(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteRoundRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      await stockPoolService.deleteRoundRecord(userId, id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getRoundHistory(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const result = await tradingRoundService.getRoundHistory(userId, stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询交易轮次历史失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getRoundDetail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const roundId = parseInt(c.req.param('roundId'));
      const result = await tradingRoundService.getRoundDetail(userId, stockCode, roundId);
      if (!result) return c.json(fail(1005, '轮次记录不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询轮次详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 手动调整最高盈利，重新计算警戒/撤离价格、当前跌落、模式切换、持股状态等衍生指标
   * 路由：POST /stockPool/:stockCode/adjust-highest-profit
   */
  async adjustHighestProfit(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json();

      const raw = body?.newHighestProfit;
      if (raw === undefined || raw === null) {
        return c.json(fail(1001, 'newHighestProfit 不能为空'));
      }
      const newHighestProfit = Number(raw);
      if (Number.isNaN(newHighestProfit)) {
        return c.json(fail(1001, 'newHighestProfit 必须是有效数字'));
      }

      const result = await stockPoolService.adjustHighestProfit(userId, stockCode, newHighestProfit);
      return c.json(success(result, '最高盈利调整成功'));
    } catch (error: any) {
      if (error?.code === 'NOT_FOUND') {
        return c.json(fail(1005, '股池记录不存在，请先上传快照'));
      }
      logger.error('调整最高盈利失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
