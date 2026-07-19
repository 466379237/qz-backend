import { eq, and, isNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { sysConfigs } from '../db/schema.js';
import type { SaveSysConfigDto } from '../types/index.js';

/**
 * 系统配置服务
 * 管理系统运行参数（如同步频率、通知开关等）
 */
export class SysConfigService {
  /** 查询配置列表，支持按 group 筛选，过滤已软删除的记录 */
  async getList(group?: string) {
    const db = getDb();
    const conditions = and(
      isNull(sysConfigs.deletedAt),
      group ? eq(sysConfigs.configGroup, group) : undefined,
    );
    return db.select().from(sysConfigs).where(conditions).orderBy(sysConfigs.configGroup, sysConfigs.configKey);
  }

  /** 按 key 查询单个配置 */
  async getByKey(configKey: string) {
    const db = getDb();
    const result = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, configKey)).limit(1);
    return result[0] || null;
  }

  /** 创建配置 */
  async create(data: SaveSysConfigDto) {
    const db = getDb();
    await db.insert(sysConfigs).values({
      uuid: generateUuid(),
      configKey: data.configKey,
      configValue: data.configValue,
      configName: data.configName,
      configGroup: data.configGroup || 'system',
      description: data.description || null,
      enabled: data.enabled !== undefined ? data.enabled : true,
    });
  }

  /** 更新配置 */
  async update(id: number, data: Partial<SaveSysConfigDto>) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.configKey !== undefined) updateData.configKey = data.configKey;
    if (data.configValue !== undefined) updateData.configValue = data.configValue;
    if (data.configName !== undefined) updateData.configName = data.configName;
    if (data.configGroup !== undefined) updateData.configGroup = data.configGroup;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    await db.update(sysConfigs).set(updateData).where(eq(sysConfigs.id, id));
  }

  /** 切换启用状态 */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db.select().from(sysConfigs).where(eq(sysConfigs.id, id)).limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    await db.update(sysConfigs).set({ enabled: newEnabled, updatedAt: new Date() }).where(eq(sysConfigs.id, id));
    return newEnabled;
  }

  /** 软删除：设置 deleted_at 时间戳 */
  async delete(id: number) {
    const db = getDb();
    await db.update(sysConfigs).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(sysConfigs.id, id));
  }
}

export const sysConfigService = new SysConfigService();
