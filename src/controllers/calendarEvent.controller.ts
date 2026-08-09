/**
 * 日历事件控制器
 */
import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { calendarEventService } from '../services/calendarEvent.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

export const calendarEventController = {
  async getCalendarEvents(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const year = query.year ? parseInt(query.year) : new Date().getFullYear();
      const month = query.month ? parseInt(query.month) : (new Date().getMonth() + 1);

      const result = await calendarEventService.getCalendarEvents(userId, year, month);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createCalendarEvent(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { date, priority, title, content } = body;

      if (!date) return c.json(fail(1001, 'date 不能为空'));
      if (!priority) return c.json(fail(1001, 'priority 不能为空'));
      if (!title) return c.json(fail(1001, 'title 不能为空'));
      if (!content) return c.json(fail(1001, 'content 不能为空'));

      const result = await calendarEventService.createCalendarEvent(userId, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建日历事件失败: ' + (error.message || '') + (error.stack ? '\n' + error.stack : ''));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateCalendarEvent(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await calendarEventService.getCalendarEventById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '日历事件不存在'));
      }

      const result = await calendarEventService.updateCalendarEvent(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteCalendarEvent(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const result = await calendarEventService.deleteCalendarEvent(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除日历事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
