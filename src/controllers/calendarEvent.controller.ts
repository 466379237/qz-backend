/**
 * 日历事件控制器
 */
import { Context } from 'hono';
import { calendarEventService } from '../services/calendarEvent.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

export const calendarEventController = {
  /**
   * GET /api/v1/calendarEvents
   * 按月查询日历事件
   */
  async getCalendarEvents(c: Context) {
    try {
      const query = c.req.query();
      const year = query.year ? parseInt(query.year) : new Date().getFullYear();
      const month = query.month ? parseInt(query.month) : (new Date().getMonth() + 1);

      const result = await calendarEventService.getCalendarEvents(year, month);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/calendarEvents
   * 创建日历事件
   */
  async createCalendarEvent(c: Context) {
    try {
      const body = await c.req.json();
      const { date, priority, title, content } = body;

      if (!date) return c.json(fail(1001, 'date 不能为空'));
      if (!priority) return c.json(fail(1001, 'priority 不能为空'));
      if (!title) return c.json(fail(1001, 'title 不能为空'));
      if (!content) return c.json(fail(1001, 'content 不能为空'));

      const result = await calendarEventService.createCalendarEvent(body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建日历事件失败: ' + (error.message || '') + (error.stack ? '\n' + error.stack : ''));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/v1/calendarEvents/:id
   * 更新日历事件
   */
  async updateCalendarEvent(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await calendarEventService.getCalendarEventById(id);
      if (!existing) {
        return c.json(fail(1005, '日历事件不存在'));
      }

      const result = await calendarEventService.updateCalendarEvent(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/v1/calendarEvents/:id
   * 删除日历事件
   */
  async deleteCalendarEvent(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await calendarEventService.deleteCalendarEvent(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
