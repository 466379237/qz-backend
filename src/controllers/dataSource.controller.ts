import { Context } from 'hono';
import { dataSourceService, DataSourceError } from '../services/dataSource.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 数据源管理控制器
 * 语义：页面只改「源是否存在 / 是否启用 / 超时 / 重试」，不负责顺序（顺序在工作流画布）。
 */
export const dataSourceController = {
  /** GET /api/v1/data-sources */
  async getList(c: Context) {
    try {
      const list = await dataSourceService.list({
        category: c.req.query('category'),
        enabled: c.req.query('enabled'),
        keyword: c.req.query('keyword'),
      });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询数据源列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/data-sources/catalog */
  async getCatalog(c: Context) {
    try {
      return c.json(success(await dataSourceService.catalog()));
    } catch (error: any) {
      logger.error('查询数据源目录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/data-sources */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      const created = await dataSourceService.create(body);
      return c.json(success(created, '注册成功'));
    } catch (error: any) {
      logger.error('注册数据源失败:', error.message);
      return c.json(fail(1001, error instanceof DataSourceError ? error.message : '注册失败'));
    }
  },

  /** PUT /api/v1/data-sources/:id */
  async update(c: Context) {
    try {
      const id = Number(c.req.param('id'));
      const body = await c.req.json();
      const updated = await dataSourceService.update(id, body);
      return c.json(success(updated, '更新成功'));
    } catch (error: any) {
      logger.error('更新数据源失败:', error.message);
      return c.json(fail(1001, error instanceof DataSourceError ? error.message : '更新失败'));
    }
  },

  /** PATCH /api/v1/data-sources/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = Number(c.req.param('id'));
      return c.json(success(await dataSourceService.toggle(id)));
    } catch (error: any) {
      logger.error('切换数据源状态失败:', error.message);
      return c.json(fail(1001, error instanceof DataSourceError ? error.message : '切换失败'));
    }
  },

  /** DELETE /api/v1/data-sources/:id */
  async remove(c: Context) {
    try {
      const id = Number(c.req.param('id'));
      await dataSourceService.softDelete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除数据源失败:', error.message);
      return c.json(fail(1001, error instanceof DataSourceError ? error.message : '删除失败'));
    }
  },

  /** POST /api/v1/data-sources/:id/test */
  async test(c: Context) {
    try {
      const id = Number(c.req.param('id'));
      const result = await dataSourceService.test(id);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('测试数据源失败:', error.message);
      return c.json(fail(1001, error instanceof DataSourceError ? error.message : '测试失败'));
    }
  },
};
