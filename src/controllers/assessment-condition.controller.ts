import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { assessmentConditionService } from '../services/assessment-condition.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { SaveAssessmentConditionsDto } from '../types/index.js';

/**
 * 股票评估条件控制器
 */
export const assessmentConditionController = {
  async getConditions(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const result = await assessmentConditionService.getConditions(userId, stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询评估条件失败:', error.message);
      return c.json(fail(5000, '查询评估条件失败'));
    }
  },

  async saveConditions(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const body = await c.req.json<SaveAssessmentConditionsDto>();
      if (!body.conditions || !Array.isArray(body.conditions)) {
        return c.json(fail(4001, '条件列表不能为空'));
      }
      await assessmentConditionService.saveConditions(userId, stockCode, body.conditions);
      return c.json(success(null, '评估条件保存成功'));
    } catch (error: any) {
      logger.error('保存评估条件失败:', error.message);
      return c.json(fail(5000, '保存评估条件失败'));
    }
  },
};
