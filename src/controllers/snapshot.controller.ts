import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { snapshotService } from '../modules/data-analysis/providers/business/snapshot.provider.js';
import { holdingService } from '../services/holding.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { UploadSnapshotDto } from '../types/index.js';

/** 使用本地时区格式化日期为 YYYY-MM-DD（与 snapshot.service 口径一致） */
function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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
      // 只接受 6 位证券代码，避免把非法值带进取价分支
      const newListingCodes = Array.isArray(body.newListingCodes)
        ? body.newListingCodes.map(c => String(c).trim()).filter(c => /^\d{6}$/.test(c))
        : undefined;
      const result = await snapshotService.uploadSnapshot(userId, body.content, body.snapshotDate, body.title, body.overwrite, newListingCodes);
      return c.json(success(result));
    } catch (error: any) {
      // 无行情证券（新股/新债）→ 返回 4093 + 缺失清单，前端弹框确认后带 newListingCodes 重试
      if (error?.code === 4093) {
        return c.json(fail(4093, error.message || '存在无行情证券，请确认是否新股/新债', error.data));
      }
      // 同日已有快照（code 4092）→ 返回业务错误码，前端据此提示是否覆盖
      const code = typeof error?.code === 'number' ? error.code : 5000;
      logger.error('上传快照失败:', error.message);
      return c.json(fail(code, error.message || '上传快照失败'));
    }
  },

  /**
   * 上传快照同日预检（一个日期只能有一个快照）
   * body: { snapshotDate: 'YYYY-MM-DD' }
   */
  async checkSnapshotDate(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<{ snapshotDate?: string }>();
      if (!body.snapshotDate) {
        return c.json(fail(4001, '快照日期不能为空'));
      }
      const result = await snapshotService.checkSnapshotDate(userId, body.snapshotDate);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('快照日期预检失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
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
      // 当前轮开仓日期（上传驱动权威轮口径，与持仓详情页 currentRound.openDate 一致）：
      // 前端「盈亏趋势图」据此过滤快照，仅展示本轮数据，之前轮次不纳入
      const roundStartDate = await holdingService.getCurrentRoundStartDate(userId, stockCode);
      return c.json(success({
        stockCode,
        stockName: holding?.stockName || '',
        roundStartDate: roundStartDate ? formatLocalDate(roundStartDate) : null,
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
