/**
 * 日历事件路由
 */
import { Hono } from 'hono';
import { calendarEventController } from '../controllers/calendarEvent.controller.js';

export function registerCalendarEventRoutes(app: Hono) {
  const ce = new Hono();

  // GET /api/v1/calendarEvents - 按月查询日历事件
  ce.get('/', (c) => calendarEventController.getCalendarEvents(c));

  // POST /api/v1/calendarEvents - 创建日历事件
  ce.post('/', (c) => calendarEventController.createCalendarEvent(c));

  // PUT /api/v1/calendarEvents/:id - 更新日历事件
  ce.put('/:id', (c) => calendarEventController.updateCalendarEvent(c));

  // DELETE /api/v1/calendarEvents/:id - 删除日历事件
  ce.delete('/:id', (c) => calendarEventController.deleteCalendarEvent(c));

  app.route('/api/v1/calendarEvents', ce);
}
