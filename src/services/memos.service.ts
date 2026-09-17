import { eq, and, isNull, like, or, asc, desc, count } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { memos } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateMemoDto, UpdateMemoDto, MemoListQuery } from '../types/index.js';

/**
 * 备忘录服务 — CRUD（软删除）
 * 备忘是「不确定什么时候操作」的无固定日期留存记录，与 weekly_plans（计划）分离，靠完成状态管理。
 */
export class MemoService {
  /** 列表（可选按 isDone / keyword 过滤，简单分页，未完成在前，createdAt 倒序） */
  async getList(userId: number, query: MemoListQuery = {}) {
    const db = getDb();
    const page = query.page || 1;
    const pageSize = query.pageSize || 50;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(memos.userId, userId), isNull(memos.deletedAt)];
    if (query.isDone === 0 || query.isDone === 1) {
      conditions.push(eq(memos.isDone, query.isDone === 1));
    }
    if (query.keyword) {
      const kw = `%${String(query.keyword).trim()}%`;
      conditions.push(or(
        like(memos.title, kw),
        like(memos.content, kw),
        like(memos.stockName, kw),
      ));
    }
    const where = and(...conditions);

    const [totalRow] = await db
      .select({ total: count() })
      .from(memos)
      .where(where);
    const list = await db
      .select()
      .from(memos)
      .where(where)
      .orderBy(asc(memos.isDone), desc(memos.createdAt))
      .limit(pageSize)
      .offset(offset);

    return {
      list: list.map((r) => this.toMemo(r)),
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** 新建备忘 */
  async create(userId: number, data: CreateMemoDto) {
    const title = String(data.title || '').trim();
    const content = String(data.content || '').trim();
    if (!title && !content) throw new Error('备忘标题或内容不能为空');

    const db = getDb();
    const result = await db
      .insert(memos)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode: String(data.stockCode || '').trim().slice(0, 10),
        stockName: String(data.stockName || '').trim().slice(0, 32),
        title,
        content,
        priority: data.priority || 2,
        isDone: false,
      })
      .$returningId();

    const id = result[0]?.id;
    if (!id) throw new Error('创建备忘失败');
    logger.info(`备忘已创建: id=${id}, ${title || '(无标题)'}`);
    return this.getById(userId, id);
  }

  /** 更新备忘 */
  async update(userId: number, id: number, data: UpdateMemoDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('备忘不存在');

    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (data.stockCode !== undefined) updateData.stockCode = String(data.stockCode || '').trim().slice(0, 10);
    if (data.stockName !== undefined) updateData.stockName = String(data.stockName || '').trim().slice(0, 32);
    if (data.title !== undefined) updateData.title = String(data.title || '').trim();
    if (data.content !== undefined) updateData.content = String(data.content || '').trim() || null;
    if (data.priority !== undefined) updateData.priority = data.priority;

    if (!updateData.title && !updateData.content) throw new Error('备忘标题或内容不能为空');

    const db = getDb();
    await db
      .update(memos)
      .set(updateData)
      .where(and(eq(memos.id, id), eq(memos.userId, userId)));

    return this.getById(userId, id);
  }

  /** 翻转完成状态 */
  async toggleDone(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('备忘不存在');

    const db = getDb();
    await db
      .update(memos)
      .set({ isDone: !existing.isDone, updatedAt: new Date() })
      .where(and(eq(memos.id, id), eq(memos.userId, userId)));

    return this.getById(userId, id);
  }

  /** 软删除 */
  async remove(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('备忘不存在');

    const db = getDb();
    await db
      .update(memos)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(and(eq(memos.id, id), eq(memos.userId, userId)));
  }

  /** 按 ID 获取 */
  async getById(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(memos)
      .where(and(
        eq(memos.id, id),
        eq(memos.userId, userId),
        isNull(memos.deletedAt),
      ))
      .limit(1);
    return row ? this.toMemo(row) : null;
  }

  /** DB 行 → 接口返回（剥离内部字段） */
  private toMemo(row: Record<string, any>) {
    return {
      id: row.id,
      uuid: row.uuid,
      stockCode: row.stockCode || undefined,
      stockName: row.stockName || undefined,
      title: row.title || undefined,
      content: row.content || null,
      priority: row.priority ?? undefined,
      isDone: !!row.isDone,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

export const memosService = new MemoService();