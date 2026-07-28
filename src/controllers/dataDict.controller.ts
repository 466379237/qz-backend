import { Context } from 'hono';
import { dataDictService } from '../services/dataDict.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 数据字典控制器
 * 使用 dictKey 作为字典类型唯一标识
 */
export const dataDictController = {
  /** GET /api/v1/data-dicts */
  async getList(c: Context) {
    try {
      const query = c.req.query();
      const result = await dataDictService.getList({
        dictKey: query.dictKey,
        page: query.page ? parseInt(query.page) : undefined,
        pageSize: query.pageSize ? parseInt(query.pageSize) : undefined,
        keyword: query.keyword,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询数据字典失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/data-dicts/keys */
  async getKeys(c: Context) {
    try {
      const keys = await dataDictService.getDictKeys();
      return c.json(success(keys));
    } catch (error: any) {
      logger.error('查询字典 Key 失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/data-dicts/types/summary */
  async getTypesSummary(c: Context) {
    try {
      const summary = await dataDictService.getTypesSummary();
      return c.json(success(summary));
    } catch (error: any) {
      logger.error('查询字典类型汇总失败:', error);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/data-dicts/types/:dictKey */
  async deleteByKey(c: Context) {
    try {
      const dictKey = c.req.param('dictKey');
      await dataDictService.deleteByKey(dictKey);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除字典类型失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/data-dicts/types/:dictKey/toggle */
  async toggleByKey(c: Context) {
    try {
      const dictKey = c.req.param('dictKey');
      const result = await dataDictService.toggleByKey(dictKey);
      if (result === null) return c.json(fail(1005, '字典类型不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('切换字典类型状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/data-dicts/types/:dictKey/name */
  async updateNameByKey(c: Context) {
    try {
      const dictKey = c.req.param('dictKey');
      const body = await c.req.json();
      if (!body.dictName) return c.json(fail(1001, 'dictName 不能为空'));
      await dataDictService.updateNameByKey(dictKey, body.dictName);
      return c.json(success(null, '更新成功'));
    } catch (error: any) {
      logger.error('更新字典类型名称失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/data-dicts/types */
  async createType(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.dictName) return c.json(fail(1001, 'dictName 不能为空'));
      if (!body.dictKey) return c.json(fail(1001, 'dictKey 不能为空'));
      await dataDictService.createType(body);
      return c.json(success(null, '新增类目成功'));
    } catch (error: any) {
      logger.error('创建字典类目失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/data-dicts */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.dictLabel) return c.json(fail(1001, 'dictLabel 不能为空'));
      if (!body.dictValue) return c.json(fail(1001, 'dictValue 不能为空'));
      if (!/^[a-zA-Z0-9_\-./]+$/.test(body.dictValue)) {
        return c.json(fail(1001, '字典值只能包含英文、数字、下划线和常用标点符号'));
      }
      await dataDictService.create(body);
      return c.json(success(null, '创建成功'));
    } catch (error: any) {
      logger.error('创建数据字典失败:', error);
      if (error.message?.includes('Duplicate entry') || error.errno === 1062) {
        return c.json(fail(1002, '字典值已存在，请使用其他值'));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/data-dicts/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      if (body.dictValue !== undefined && body.dictValue !== null) {
        return c.json(fail(1001, '字典值不允许修改'));
      }
      await dataDictService.update(id, body);
      return c.json(success(null, '更新成功'));
    } catch (error: any) {
      logger.error('更新数据字典失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/data-dicts/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await dataDictService.delete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除数据字典失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/data-dicts/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const newEnabled = await dataDictService.toggleEnabled(id);
      if (newEnabled === null) return c.json(fail(1005, '字典项不存在'));
      return c.json(success({ enabled: newEnabled }));
    } catch (error: any) {
      logger.error('切换字典状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
