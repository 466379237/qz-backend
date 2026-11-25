/**
 * 操作记录控制器
 */
import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { operationRecordService } from '../services/operationRecord.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

export const operationRecordController = {
  /** GET /api/v1/operation-records */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const page = query.page ? parseInt(query.page, 10) : 1;
      const pageSize = query.pageSize ? parseInt(query.pageSize, 10) : 10;

      const result = await operationRecordService.list(userId, {
        tradeDate: query.tradeDate,
        startDate: query.startDate,
        endDate: query.endDate,
        stockCode: query.stockCode,
        direction: query.direction,
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 10,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询操作记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/operation-records/import */
  async importExcel(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.parseBody();
      const file = body['file'];

      if (!file || typeof file === 'string') {
        return c.json(fail(1001, '请上传 Excel 文件（字段名 file）'));
      }

      const fileObj = file as File;
      const name = fileObj.name || '';
      if (!/\.(xlsx|xls)$/i.test(name)) {
        return c.json(fail(1001, '仅支持 .xlsx / .xls 文件'));
      }

      const buffer = Buffer.from(await fileObj.arrayBuffer());
      if (buffer.length === 0) {
        return c.json(fail(1001, '文件内容为空'));
      }

      const result = await operationRecordService.importFromExcel(userId, buffer);
      return c.json(success(result, `导入完成：新增 ${result.imported} 条，跳过 ${result.skipped} 条`));
    } catch (error: any) {
      logger.error('导入操作记录失败: ' + (error.message || '') + (error.stack ? '\n' + error.stack : ''));
      const msg = error.message || '服务器内部错误';
      // 业务校验错误用 1001
      if (
        msg.includes('表头') ||
        msg.includes('Excel') ||
        msg.includes('可导入') ||
        msg.includes('工作表')
      ) {
        return c.json(fail(1001, msg));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/operation-records/ops-preview — 混合成本预检（连续性 + 汇总持股） */
  async opsPreview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const tradeDate = (c.req.query('tradeDate') || '').trim();
      if (!tradeDate) {
        return c.json(fail(1001, '成交日期 tradeDate 不能为空'));
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
        return c.json(fail(1001, '成交日期格式无效，应为 YYYY-MM-DD'));
      }

      const result = await operationRecordService.buildOpsMergePreview(userId, tradeDate);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('操作记录预检失败: ' + (error.message || '') + (error.stack ? '\n' + error.stack : ''));
      const msg = error.message || '服务器内部错误';
      if (
        msg.includes('成交日期') ||
        msg.includes('日期') ||
        msg.includes('格式') ||
        msg.includes('操作记录') ||
        msg.includes('成本') ||
        msg.includes('连续')
      ) {
        return c.json(fail(1001, msg));
      }
      return c.json(fail(5000, msg));
    }
  },

  /** POST /api/v1/operation-records/upload-snapshot — 按成交日混合成本并完整上传快照 */
  async uploadSnapshot(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const tradeDate = typeof body?.tradeDate === 'string' ? body.tradeDate.trim() : '';
      const title = typeof body?.title === 'string' ? body.title.trim() : undefined;
      const overwrite = typeof body?.overwrite === 'boolean' ? body.overwrite : undefined;
      // 已确认的新股/新债代码（无 K 线时按文本价计入），非法值过滤掉
      const newListingCodes = Array.isArray(body?.newListingCodes)
        ? body.newListingCodes.map((c: any) => String(c).trim()).filter((c: string) => /^\d{6}$/.test(c))
        : undefined;

      if (!tradeDate) {
        return c.json(fail(1001, '成交日期 tradeDate 不能为空'));
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
        return c.json(fail(1001, '成交日期格式无效，应为 YYYY-MM-DD'));
      }

      const result = await operationRecordService.uploadSnapshotFromTradeDate(
        userId,
        tradeDate,
        title || undefined,
        overwrite,
        newListingCodes,
      );
      return c.json(success(result, '操作记录已混合成本并上传快照'));
    } catch (error: any) {
      logger.error('操作记录上传快照失败: ' + (error.message || '') + (error.stack ? '\n' + error.stack : ''));
      const msg = error.message || '服务器内部错误';
      // 无行情证券（新股/新债）→ 返回 4093 + 缺失清单，前端确认后重试
      if (typeof error?.code === 'number' && error.code === 4093) {
        return c.json(fail(4093, msg, error.data));
      }
      // 同日已有快照（code 4092）→ 返回业务错误码，前端据此提示是否覆盖
      if (typeof error?.code === 'number' && error.code === 4092) {
        return c.json(fail(4092, msg));
      }
      if (
        msg.includes('成交日期') ||
        msg.includes('操作记录') ||
        msg.includes('股份余额') ||
        msg.includes('未能解析') ||
        msg.includes('格式') ||
        msg.includes('连续') ||
        msg.includes('成本') ||
        msg.includes('持仓') ||
        msg.includes('混合') ||
        msg.includes('期望')
      ) {
        return c.json(fail(1001, msg));
      }
      return c.json(fail(5000, msg));
    }
  },

  /** DELETE /api/v1/operation-records/batch — 按 ids 硬删 */
  async deleteByIds(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const ids = Array.isArray(body?.ids) ? body.ids.map((id: any) => Number(id)) : [];
      if (ids.length === 0) {
        return c.json(fail(1001, 'ids 不能为空'));
      }
      const result = await operationRecordService.hardDeleteByIds(userId, ids);
      return c.json(success(result, `已删除 ${result.deleted} 条`));
    } catch (error: any) {
      logger.error('批量删除操作记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/operation-records/:id — 单条硬删 */
  async deleteById(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!Number.isFinite(id) || id <= 0) {
        return c.json(fail(1001, 'id 无效'));
      }
      const result = await operationRecordService.hardDeleteByIds(userId, [id]);
      if (result.deleted === 0) {
        return c.json(fail(1005, '记录不存在或已删除'));
      }
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除操作记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/operation-records/batches/:batchId — 按导入批次硬删 */
  async deleteBatch(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const batchId = c.req.param('batchId');
      if (!batchId) {
        return c.json(fail(1001, 'batchId 不能为空'));
      }
      const result = await operationRecordService.hardDeleteBatch(userId, batchId);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除操作记录批次失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
