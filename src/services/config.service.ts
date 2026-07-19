import { eq, and, isNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { signalSources } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateSourceDto, UpdateSourceDto } from '../types/index.js';

/**
 * 信号来源配置服务 — CRUD
 */
export class ConfigService {

  /**
   * 查询所有启用的信号来源
   */
  async getSources() {
    const db = getDb();
    return db
      .select()
      .from(signalSources)
      .where(and(isNull(signalSources.deletedAt)));
  }

  /**
   * 新增信号来源
   */
  async createSource(data: CreateSourceDto) {
    const db = getDb();
    const result = await db
      .insert(signalSources)
      .values({
        uuid: generateUuid(),
        sourceName: data.sourceName,
        sourcePhone: data.sourcePhone,
        keywordPattern: data.keywordPattern,
        enabled: data.enabled,
      })
      .$returningId();

    const sourceId = result[0]?.id;
    logger.info(`信号来源已创建: id=${sourceId}, ${data.sourceName}`);
    return { id: sourceId, ...data };
  }

  /**
   * 更新信号来源
   */
  async updateSource(id: number, data: UpdateSourceDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.sourceName !== undefined) updateData.sourceName = data.sourceName;
    if (data.sourcePhone !== undefined) updateData.sourcePhone = data.sourcePhone;
    if (data.keywordPattern !== undefined) updateData.keywordPattern = data.keywordPattern;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;

    await db
      .update(signalSources)
      .set(updateData)
      .where(and(eq(signalSources.id, id), isNull(signalSources.deletedAt)));

    logger.info(`信号来源已更新: id=${id}`);
    return this.getSourceById(id);
  }

  /**
   * 根据ID查询信号来源
   */
  async getSourceById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(signalSources)
      .where(and(eq(signalSources.id, id), isNull(signalSources.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 逻辑删除信号来源
   */
  async deleteSource(id: number) {
    const db = getDb();
    await db
      .update(signalSources)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(signalSources.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const configService = new ConfigService();
