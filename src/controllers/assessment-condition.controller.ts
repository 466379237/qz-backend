import { Context } from 'hono';
import { assessmentConditionService } from '../services/assessment-condition.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { SaveAssessmentConditionsDto } from '../types/index.js';

/**
 * 股票评估条件控制器
 */
export const assessmentConditionController = {
  /**
   * GET /api/v1/holdings/assessment-conditions/:stockCode
   * 获取某只股票的所有评估条件（按符合/不符合分组）
   */
  async getConditions(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const result = await assessmentConditionService.getConditions(stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询评估条件失败:', error.message);
      return c.json(fail(5000, '查询评估条件失败'));
    }
  },

  /**
   * POST /api/v1/holdings/assessment-conditions/:stockCode
   * 保存某只股票的评估条件（全量替换）
   */
  async saveConditions(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const body = await c.req.json<SaveAssessmentConditionsDto>();
      if (!body.conditions || !Array.isArray(body.conditions)) {
        return c.json(fail(4001, '条件列表不能为空'));
      }
      await assessmentConditionService.saveConditions(stockCode, body.conditions);
      return c.json(success(null, '评估条件保存成功'));
    } catch (error: any) {
      logger.error('保存评估条件失败:', error.message);
      return c.json(fail(5000, '保存评估条件失败'));
    }
  },
};
