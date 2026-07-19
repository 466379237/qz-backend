import { Context } from 'hono';
import { snapshotService } from '../services/snapshot.service.js';
import { holdingService } from '../services/holding.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { UploadSnapshotDto } from '../types/index.js';

/**
 * 持仓快照控制器
 */
export const snapshotController = {
  /**
   * POST /api/v1/holdings/upload-snapshot
   * 上传快照数据（文本方式）
   */
  async uploadSnapshot(c: Context) {
    try {
      const body = await c.req.json<UploadSnapshotDto>();
      if (!body.content || !body.content.trim()) {
        return c.json(fail(4001, '快照内容不能为空'));
      }
      const result = await snapshotService.uploadSnapshot(body.content, body.snapshotDate, body.title);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('上传快照失败:', error.message);
      return c.json(fail(5000, error.message || '上传快照失败'));
    }
  },

  /**
   * GET /api/v1/holdings/snapshot-history/:stockCode
   * 获取单只股票的历史快照
   */
  async getSnapshotHistory(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      // 同时获取股票名称
      const holding = await holdingService.getHoldingByStock(stockCode);
      const records = await snapshotService.getHistoryByStock(stockCode);
      return c.json(success({
        stockCode,
        stockName: holding?.stockName || '',
        records,
      }));
    } catch (error: any) {
      logger.error('查询历史快照失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/v1/holdings/snapshot-batches
   * 获取所有上传批次列表
   */
  async listBatches(c: Context) {
    try {
      const startDate = c.req.query('startDate');
      const endDate = c.req.query('endDate');
      const batches = await snapshotService.listBatches(startDate, endDate);
      logger.info(`查询上传批次列表: ${batches.length} 条`);
      return c.json(success(batches));
    } catch (error: any) {
      logger.error('查询上传批次列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/v1/holdings/snapshot-batches/:batchId
   * 获取某批次详情
   */
  async getBatchDetail(c: Context) {
    try {
      const batchId = c.req.param('batchId');
      if (!batchId) {
        return c.json(fail(4001, '批次ID不能为空'));
      }
      const records = await snapshotService.getBatchDetail(batchId);
      return c.json(success({ batchId, records }));
    } catch (error: any) {
      logger.error('查询批次详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/v1/holdings/snapshot-batches/:batchId
   * 删除某批次所有记录
   */
  async deleteBatch(c: Context) {
    try {
      const batchId = c.req.param('batchId');
      if (!batchId) {
        return c.json(fail(4001, '批次ID不能为空'));
      }
      const deletedCount = await snapshotService.deleteBatch(batchId);
      return c.json(success({
        batchId,
        deletedCount,
        message: `已删除 ${deletedCount} 条记录`,
      }));
    } catch (error: any) {
      logger.error('删除批次失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
