import { Context } from 'hono';
import { stockPoolService } from '../services/stockPool.service.js';
import { tradingRoundService } from '../services/tradingRound.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 股池控制器
 */
export const stockPoolController = {
  /**
   * GET /api/stockPool
   * 查询股池列表（分页）
   */
  async getList(c: Context) {
    try {
      const query = c.req.query();
      const result = await stockPoolService.getList({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        stockCode: query.stockCode,
        stockName: query.stockName,
        securityType: query.securityType,
        industry: query.industry,
        stockSource: query.stockSource,
        sortField: query.sortField,
        sortOrder: query.sortOrder,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/stockPool
   * 创建股池记录
   */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.stockCode) return c.json(fail(1001, 'stockCode 不能为空'));
      if (!body.stockName) return c.json(fail(1001, 'stockName 不能为空'));

      // 检查是否已存在
      const existing = await stockPoolService.getByStockCode(body.stockCode);
      if (existing) return c.json(fail(4001, '该股票已在股池中'));

      const result = await stockPoolService.create(body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/stockPool/:id
   * 更新股池记录
   */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await stockPoolService.getById(id);
      if (!existing) return c.json(fail(1005, '股池记录不存在'));

      const result = await stockPoolService.update(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/stockPool/:id
   * 删除股池记录（软删除）
   */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));

      const existing = await stockPoolService.getById(id);
      if (!existing) return c.json(fail(1005, '股池记录不存在'));

      const result = await stockPoolService.delete(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除股池失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ========== 轮次记录 ==========

  /**
   * GET /api/stockPool/:stockCode
   * 按股票代码查询单条股池记录
   */
  async getByStockCode(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getByStockCode(stockCode);
      if (!result) return c.json(fail(1005, '股池记录不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询股池记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/stockPool/:stockCode/roundRecords/latest
   * 获取该股票当前轮次的所有记录
   */
  async getLatestRoundRecords(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getLatestRoundRecords(stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询当前轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/stockPool/:stockCode/roundRecords
   * 获取该股票所有轮次记录
   */
  async getRoundRecords(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const result = await stockPoolService.getRoundRecords(stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/stockPool/:stockCode/roundRecords
   * 新增轮次记录
   */
  async createRoundRecord(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json();
      if (!body.roundNumber && body.roundNumber !== 0) return c.json(fail(1001, 'roundNumber 不能为空'));

      // 获取股票名称
      const poolRecord = await stockPoolService.getByStockCode(stockCode);
      const stockName = poolRecord?.stockName || '';

      const result = await stockPoolService.addRoundRecord(stockCode, stockName, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/stockPool/roundRecords/:id
   * 更新轮次记录
   */
  async updateRoundRecord(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await stockPoolService.updateRoundRecord(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/stockPool/roundRecords/:id
   * 软删除轮次记录
   */
  async deleteRoundRecord(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await stockPoolService.deleteRoundRecord(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除轮次记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ========== 交易轮次历史（历史记录模块） ==========

  /**
   * GET /api/stockPool/:stockCode/round-history
   * 获取该股票的交易轮次历史列表（第几轮/状态/开平仓时间/总盈亏）
   */
  async getRoundHistory(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const result = await tradingRoundService.getRoundHistory(stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询交易轮次历史失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/stockPool/:stockCode/rounds/:roundId/detail
   * 获取轮次详情（关联交易 + 轮次期间的复盘持股数据）
   */
  async getRoundDetail(c: Context) {
    try {
      const roundId = parseInt(c.req.param('roundId'));
      const result = await tradingRoundService.getRoundDetail(roundId);
      if (!result) return c.json(fail(1005, '轮次记录不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询轮次详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
