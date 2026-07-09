import { Context } from 'hono';
import { assessmentService } from '../services/assessment.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { SaveAssessmentDto, BatchAiAssessmentDto } from '../types/index.js';

/**
 * 股票评估控制器
 */
export const assessmentController = {
  /**
   * POST /api/v1/holdings/save-assessment
   * 保存当天评估（AI + 个人）
   */
  async saveAssessment(c: Context) {
    try {
      const body = await c.req.json<SaveAssessmentDto>();
      if (!body.stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const result = await assessmentService.saveAssessment(body);
      return c.json(success(result, '评估保存成功'));
    } catch (error: any) {
      logger.error('保存评估失败:', error.message);
      return c.json(fail(5000, '保存评估失败'));
    }
  },

  /**
   * GET /api/v1/holdings/assessments/:stockCode
   * 获取某只股票的最新评估数据
   */
  async getAssessment(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const result = await assessmentService.getAssessment(stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询评估失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/holdings/batch-ai-assessment
   * 批量 AI 评估
   */
  async batchAiAssessment(c: Context) {
    try {
      const body = await c.req.json<BatchAiAssessmentDto>();
      if (!body.content || !body.content.trim()) {
        return c.json(fail(4001, '内容不能为空'));
      }
      const result = await assessmentService.batchAiAssessment(body.content, body.snapshotDate);
      return c.json(success(result, `成功导入 ${result.count} 条AI评估`));
    } catch (error: any) {
      logger.error('批量AI评估失败:', error.message);
      return c.json(fail(5000, '批量AI评估失败'));
    }
  },
};
