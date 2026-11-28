/**
 * 日历事件服务 — CRUD
 * 支持按月查询、创建、更新、删除
 */
import { eq, and, gte, lte, desc, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { calendarEvents } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateCalendarEventDto, UpdateCalendarEventDto } from '../types/index.js';

export class CalendarEventService {

  /**
   * 按月查询日历事件
   */
  async getCalendarEvents(userId: number, year: number, month: number) {
    const db = getDb();
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const endDate = `${year}-${String(month).padStart(2, '0')}-31`;

    const list = await db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.date, new Date(startDate)),
          lte(calendarEvents.date, new Date(endDate)),
          isNull(calendarEvents.deletedAt),
        ),
      )
      .orderBy(desc(calendarEvents.createdAt));

    return list;
  }

  /**
   * 创建日历事件
   */
  async createCalendarEvent(userId: number, data: CreateCalendarEventDto) {
    const db = getDb();

    // 去重护栏：同用户同日同标题（规范化）已存在则直接返回既有行，避免重复插入
    const normTitle = (s: string) => String(s || '').toLowerCase().replace(/[\s\p{P}]+/gu, '');
    const sameDay = await db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.userId, userId), sql`${calendarEvents.date} = ${data.date}`, isNull(calendarEvents.deletedAt)));
    const dup = sameDay.find((r) => normTitle(r.title) === normTitle(data.title));
    if (dup) return { id: dup.id, ...data };

    const result = await db
      .insert(calendarEvents)
      .values({
        userId,
        date: new Date(data.date),
        priority: data.priority,
        title: data.title,
        content: data.content,
        status: data.status || 'todo',
        color: data.color || '#409eff',
        note: data.note || null,
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`日历事件已创建: id=${id}, date=${data.date}, title=${data.title}`);
    return { id, ...data };
  }

  /**
   * 更新日历事件
   */
  async updateCalendarEvent(userId: number, id: number, data: UpdateCalendarEventDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.title !== undefined) updateData.title = data.title;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.status !== undefined) updateData.status = data.status;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.note !== undefined) updateData.note = data.note;

    await db
      .update(calendarEvents)
      .set(updateData)
      .where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId), isNull(calendarEvents.deletedAt)));

    logger.info(`日历事件已更新: id=${id}`);
    return this.getCalendarEventById(userId, id);
  }

  /**
   * 获取单个日历事件
   */
  async getCalendarEventById(userId: number, id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId), isNull(calendarEvents.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 删除日历事件（软删除）
   */
  async deleteCalendarEvent(userId: number, id: number) {
    const db = getDb();
    await db
      .update(calendarEvents)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId)));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const calendarEventService = new CalendarEventService();
