import { eq, isNull, asc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { planTemplates } from '../db/schema.js';
import { logger } from '../utils/logger.js';

/**
 * 计划模板服务
 */
export class PlanTemplateService {

  /**
   * 获取所有启用的模板
   */
  async getTemplates() {
    const db = getDb();
    const list = await db
      .select()
      .from(planTemplates)
      .where(eq(planTemplates.enabled, true))
      .orderBy(asc(planTemplates.sort));
    return list;
  }

  /**
   * 根据 ID 获取模板
   */
  async getTemplateById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(planTemplates)
      .where(eq(planTemplates.id, id))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 创建模板
   */
  async createTemplate(data: {
    type: string;
    name: string;
    action: 'BUY' | 'SELL' | 'WATCH';
    priority?: number;
    color?: string;
    content?: string;
    note?: string;
    sort?: number;
  }) {
    const db = getDb();
    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      type: data.type,
      name: data.name,
      action: data.action,
      priority: data.priority || 2,
      color: data.color || '#409eff',
      content: data.content || null,
      note: data.note || null,
      sort: data.sort || 0,
      enabled: true,
    };

    const result = await db
      .insert(planTemplates)
      .values(insertData as any)
      .$returningId();

    const id = result[0]?.id;
    logger.info(`计划模板已创建: id=${id}, type=${data.type}`);
    return this.getTemplateById(id);
  }

  /**
   * 更新模板
   */
  async updateTemplate(id: number, data: Partial<{
    type: string;
    name: string;
    action: 'BUY' | 'SELL' | 'WATCH';
    priority: number;
    color: string;
    content: string;
    note: string;
    sort: number;
    enabled: boolean;
  }>) {
    const db = getDb();
    const updateData: Record<string, any> = {};

    if (data.type !== undefined) updateData.type = data.type;
    if (data.name !== undefined) updateData.name = data.name;
    if (data.action !== undefined) updateData.action = data.action;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.sort !== undefined) updateData.sort = data.sort;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;

    await db
      .update(planTemplates)
      .set(updateData)
      .where(eq(planTemplates.id, id));

    logger.info(`计划模板已更新: id=${id}`);
    return this.getTemplateById(id);
  }

  /**
   * 删除模板
   */
  async deleteTemplate(id: number) {
    const db = getDb();
    await db
      .delete(planTemplates)
      .where(eq(planTemplates.id, id));

    logger.info(`计划模板已删除: id=${id}`);
    return { id };
  }
}

export const planTemplateService = new PlanTemplateService();