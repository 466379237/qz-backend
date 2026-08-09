import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { snapshotService } from '../services/snapshot.service.js';
import { holdingService } from '../services/holding.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { UploadSnapshotDto } from '../types/index.js';

/**
 * 持仓快照控制器
 */
export const snapshotController = {
  async uploadSnapshot(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<UploadSnapshotDto>();
      if (!body.content || !body.content.trim()) {
        return c.json(fail(4001, '快照内容不能为空'));
      }
      const result = await snapshotService.uploadSnapshot(userId, body.content, body.snapshotDate, body.title);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('上传快照失败:', error.message);
      return c.json(fail(5000, error.message || '上传快照失败'));
    }
  },

  async getSnapshotHistory(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const holding = await holdingService.getHoldingByStock(userId, stockCode);
      const records = await snapshotService.getHistoryByStock(userId, stockCode);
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

  async listBatches(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const startDate = c.req.query('startDate');
      const endDate = c.req.query('endDate');
      const batches = await snapshotService.listBatches(userId, startDate, endDate);
      logger.info(`查询上传批次列表: ${batches.length} 条`);
      return c.json(success(batches));
    } catch (error: any) {
      logger.error('查询上传批次列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getBatchDetail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const batchId = c.req.param('batchId');
      if (!batchId) {
        return c.json(fail(4001, '批次ID不能为空'));
      }
      const records = await snapshotService.getBatchDetail(userId, batchId);
      return c.json(success({ batchId, records }));
    } catch (error: any) {
      logger.error('查询批次详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteBatch(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const batchId = c.req.param('batchId');
      if (!batchId) {
        return c.json(fail(4001, '批次ID不能为空'));
      }
      const deletedCount = await snapshotService.deleteBatch(userId, batchId);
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
