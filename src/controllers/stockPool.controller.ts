import { Context } from 'hono';
import { stockPoolService } from '../services/stockPool.service.js';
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
        industry: query.industry,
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
};
