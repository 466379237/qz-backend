import { Context } from 'hono';
import { smsService } from '../services/sms.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 短信控制器
 * 处理短信上报和查询请求
 */
export const smsController = {
  /**
   * POST /api/sms/report
   * App上报短信（不需要JWT，使用deviceId鉴权）
   */
  async reportSms(c: Context) {
    try {
      const body = await c.req.json();
      const { deviceId, smsList } = body;

      if (!deviceId) {
        return c.json(fail(1001, 'deviceId 不能为空'));
      }
      if (!smsList || !Array.isArray(smsList) || smsList.length === 0) {
        return c.json(fail(1001, 'smsList 不能为空'));
      }

      let inserted = 0;
      let skipped = 0;

      for (const smsItem of smsList) {
        const result = await smsService.saveSmsRecord(deviceId, smsItem);
        if (result.inserted) inserted++;
        else skipped++;
      }

      return c.json(success({
        total: smsList.length,
        inserted,
        skipped,
        parseQueueLength: inserted,
      }));
    } catch (error: any) {
      logger.error('短信上报失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/sms
   * 查询短信列表（分页+筛选）
   */
  async getSmsRecords(c: Context) {
    try {
      const query = c.req.query();
      const result = await smsService.getRecords({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        smsType: query.smsType,
        parseStatus: query.parseStatus,
        startDate: query.startDate,
        endDate: query.endDate,
        sortBy: query.sortBy || 'smsDate',
        sortOrder: query.sortOrder || 'desc',
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询短信列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/sms/:id
   * 查询单条短信详情
   */
  async getSmsRecord(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const record = await smsService.getRecordById(id);
      if (!record) {
        return c.json(fail(1005, '短信记录不存在'));
      }
      return c.json(success(record));
    } catch (error: any) {
      logger.error('查询短信详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/sms/:id
   * 逻辑删除短信记录
   */
  async deleteSmsRecord(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await smsService.deleteRecord(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除短信记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
