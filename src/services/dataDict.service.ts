import { eq, and, desc, isNull, count, like, or } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { dataDicts } from '../db/schema.js';
import type { SaveDataDictDto, CreateDictTypeDto } from '../types/index.js';

/**
 * 数据字典服务
 * 管理枚举值（如行业分类、交易方向、信号类型等），支持增删启停
 * 统一使用 dict_key 作为字典类型标识（dict_type 已弃用）
 */
export class DataDictService {
  /**
   * 分页查询字典值列表，支持按 dictKey 筛选 + keyword 模糊搜索（只返回 ITEM 行，过滤 CATALOG 行）
   */
  async getList(params: {
    dictKey?: string;
    page?: number;
    pageSize?: number;
    keyword?: string;
  }) {
    const db = getDb();

    const conditions: any[] = [
      eq(dataDicts.dictRowType, 'ITEM'),
      isNull(dataDicts.deletedAt),
    ];
    if (params.dictKey) conditions.push(eq(dataDicts.dictKey, params.dictKey));
    if (params.keyword) {
      conditions.push(
        or(
          like(dataDicts.dictLabel, `%${params.keyword}%`),
          like(dataDicts.dictValue, `%${params.keyword}%`),
        )
      );
    }

    const where = and(...conditions);

    // 未传 page 时：返回全量数组（向后兼容，供全量调用方使用）
    if (params.page === undefined) {
      return db.select().from(dataDicts).where(where).orderBy(dataDicts.sort);
    }

    // 传 page 时：返回分页格式
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const totalResult = await db.select({ total: count() }).from(dataDicts).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(dataDicts)
      .where(where)
      .orderBy(dataDicts.sort)
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /** 获取所有字典 Key 列表（去重，过滤已软删除） */
  async getDictKeys() {
    const db = getDb();
    const result = await db.selectDistinct({ dictKey: dataDicts.dictKey }).from(dataDicts).where(isNull(dataDicts.deletedAt));
    return result.map(r => r.dictKey);
  }

  /** 获取类型汇总：每个类型的名称、key、项数、启用数（过滤已软删除） */
  async getTypesSummary() {
    const db = getDb();
    const result = await db.select().from(dataDicts).where(isNull(dataDicts.deletedAt)).orderBy(dataDicts.dictKey);
    const map = new Map<string, { total: number; enabled: number; dictName: string | null; dictKey: string | null }>();
    for (const item of result) {
      const key = item.dictKey;
      if (!map.has(key)) {
        map.set(key, { total: 0, enabled: 0, dictName: item.dictName, dictKey: item.dictKey });
      }
      const entry = map.get(key)!;
      entry.total++;
      if (item.enabled) entry.enabled++;
    }
    return Array.from(map.entries()).map(([dictKey, stats]) => ({
      dictType: dictKey,
      dictName: stats.dictName,
      dictKey: stats.dictKey,
      itemCount: stats.total,
      enabledCount: stats.enabled,
    }));
  }

  /** 软删除指定 Key 的所有字典项 */
  async deleteByKey(dictKey: string) {
    const db = getDb();
    await db.update(dataDicts)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(dataDicts.dictKey, dictKey));
  }

  /** 切换指定 Key 下所有字典项的启用状态 */
  async toggleByKey(dictKey: string) {
    const db = getDb();
    const items = await db.select().from(dataDicts).where(eq(dataDicts.dictKey, dictKey)).limit(1);
    if (items.length === 0) return null;
    const newEnabled = !items[0].enabled;
    await db.update(dataDicts).set({ enabled: newEnabled, updatedAt: new Date() }).where(eq(dataDicts.dictKey, dictKey));
    return { enabled: newEnabled };
  }

  /** 创建字典项 */
  async create(data: SaveDataDictDto) {
    const db = getDb();
    await db.insert(dataDicts).values({
      uuid: generateUuid(),
      dictType: data.dictKey || null,
      dictName: data.dictName || null,
      dictKey: data.dictKey || null,
      dictLabel: data.dictLabel,
      dictValue: data.dictValue,
      sort: data.sort || 0,
      description: data.description || null,
      enabled: data.enabled !== undefined ? data.enabled : true,
    });
  }

  /** 更新字典项 */
  async update(id: number, data: Partial<SaveDataDictDto>) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.dictType !== undefined) updateData.dictType = data.dictType;
    if (data.dictName !== undefined) updateData.dictName = data.dictName;
    if (data.dictKey !== undefined) updateData.dictKey = data.dictKey;
    if (data.dictLabel !== undefined) updateData.dictLabel = data.dictLabel;
    if (data.dictValue !== undefined) updateData.dictValue = data.dictValue;
    if (data.sort !== undefined) updateData.sort = data.sort;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    await db.update(dataDicts).set(updateData).where(eq(dataDicts.id, id));
  }

  /** 删除字典项 */
  async delete(id: number) {
    const db = getDb();
    await db.delete(dataDicts).where(eq(dataDicts.id, id));
  }

  /** 切换启用状态 */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db.select().from(dataDicts).where(eq(dataDicts.id, id)).limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    await db.update(dataDicts).set({ enabled: newEnabled, updatedAt: new Date() }).where(eq(dataDicts.id, id));
    return newEnabled;
  }

  /** 更新指定 Key 下所有字典项的 dict_name */
  async updateNameByKey(dictKey: string, dictName: string) {
    const db = getDb();
    await db.update(dataDicts)
      .set({ dictName, updatedAt: new Date() })
      .where(eq(dataDicts.dictKey, dictKey));
  }

  /** 创建字典类目（CATALOG 行） */
  async createType(data: CreateDictTypeDto) {
    const db = getDb();
    await db.insert(dataDicts).values({
      uuid: generateUuid(),
      dictRowType: 'CATALOG',
      dictType: data.dictKey,
      dictName: data.dictName,
      dictKey: data.dictKey,
      dictLabel: '',
      dictValue: '',
      sort: 0,
      enabled: true,
      description: null,
    });
  }
}

export const dataDictService = new DataDictService();
