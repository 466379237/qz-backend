import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { channelService } from '../services/channel.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 渠道商管理控制器
 * 渠道商 CRUD + 启停 + 渠道商股票 CRUD + 纳入关注股票
 */
export const channelController = {
  /** 渠道商分页列表 */
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await channelService.getList(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 10,
        name: query.name,
        enabled: query.enabled,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询渠道商列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 渠道商详情 */
  async getById(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('channelId'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await channelService.getById(userId, id);
      if (!result) return c.json(fail(1005, '渠道商不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询渠道商详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 新建渠道商 */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.name?.trim()) return c.json(fail(1001, '渠道商名称不能为空'));

      const result = await channelService.create(userId, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建渠道商失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 编辑渠道商 */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('channelId'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const result = await channelService.update(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新渠道商失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 删除渠道商（软删，连带软删其下股票） */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('channelId'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await channelService.delete(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除渠道商失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 启停渠道商 */
  async toggle(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('channelId'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await channelService.toggleEnabled(userId, id);
      return c.json(success(result, result.enabled ? '已启用' : '已停用'));
    } catch (error: any) {
      logger.error('启停渠道商失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 渠道商股票列表 */
  async getStocks(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      if (!channelId) return c.json(fail(1001, 'id 参数无效'));

      const result = await channelService.getStocks(userId, channelId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询渠道商股票失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 新增渠道商股票 */
  async addStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      if (!channelId) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const result = await channelService.addStock(userId, channelId, body);
      return c.json(success(result, '添加成功'));
    } catch (error: any) {
      logger.error('添加渠道商股票失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 编辑渠道商股票 */
  async updateStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      const stockId = parseInt(c.req.param('stockId'));
      if (!channelId || !stockId) return c.json(fail(1001, '参数无效'));

      const body = await c.req.json();
      const result = await channelService.updateStock(userId, channelId, stockId, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新渠道商股票失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 删除渠道商股票 */
  async deleteStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      const stockId = parseInt(c.req.param('stockId'));
      if (!channelId || !stockId) return c.json(fail(1001, '参数无效'));

      const result = await channelService.deleteStock(userId, channelId, stockId);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除渠道商股票失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 纳入关注股票（单条） */
  async promoteStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      const stockId = parseInt(c.req.param('stockId'));
      if (!channelId || !stockId) return c.json(fail(1001, '参数无效'));

      const result = await channelService.promoteStockToWatchlist(userId, channelId, stockId);
      const msg = result.watchlistExisted
        ? `该股票已在关注列表中，已标记纳入状态（${result.stockName}）`
        : `已纳入关注股票（${result.stockName}）`;
      return c.json(success(result, msg));
    } catch (error: any) {
      logger.error('渠道商股票纳入关注失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 批量纳入关注股票 */
  async promoteBatch(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const channelId = parseInt(c.req.param('channelId'));
      if (!channelId) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const result = await channelService.promoteBatchToWatchlist(userId, channelId, {
        ids: Array.isArray(body?.ids) ? body.ids : [],
      });
      const msg = `纳入完成：成功 ${result.succeeded} 条，跳过 ${result.skipped} 条`;
      return c.json(success(result, msg));
    } catch (error: any) {
      logger.error('渠道商股票批量纳入关注失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在|未选择/.test(msg)) return c.json(fail(4001, msg));
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
