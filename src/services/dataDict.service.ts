import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { dataDicts } from '../db/schema.js';
import type { SaveDataDictDto, CreateDictTypeDto } from '../types/index.js';

/**
 * 数据字典服务
 * 管理枚举值（如行业分类、交易方向、信号类型等），支持增删启停
 * 使用 dictKey 作为字典类型唯一标识
 * dictRowType: CATALOG=字典类目, ITEM=字典值
 */
export class DataDictService {
  /** 查询字典值列表，按 dictKey 筛选（只返回 ITEM 行，过滤已软删除） */
  async getList(dictKey?: string) {
    const db = getDb();
    const conditions = dictKey
      ? and(eq(dataDicts.dictKey, dictKey), eq(dataDicts.dictRowType, 'ITEM'), isNull(dataDicts.deletedAt))
      : and(eq(dataDicts.dictRowType, 'ITEM'), isNull(dataDicts.deletedAt));
    return db.select().from(dataDicts).where(conditions).orderBy(dataDicts.sort);
  }

  /** 获取所有字典类型的 Key（从 CATALOG 行获取，过滤已软删除） */
  async getDictKeys() {
    const db = getDb();
    const result = await db.select({ dictKey: dataDicts.dictKey }).from(dataDicts)
      .where(and(eq(dataDicts.dictRowType, 'CATALOG'), isNull(dataDicts.deletedAt)));
    return result.map(r => r.dictKey);
  }

  /** 获取类型汇总：从 CATALOG 行取名称，统计 ITEM 行的项数/启用数（过滤已软删除） */
  async getTypesSummary() {
    const db = getDb();
    const catalogRows = await db.select().from(dataDicts)
      .where(and(eq(dataDicts.dictRowType, 'CATALOG'), isNull(dataDicts.deletedAt)));

    const summary = await Promise.all(catalogRows.map(async (catalog) => {
      const key = catalog.dictKey || '';
      const items = await db.select().from(dataDicts)
        .where(and(eq(dataDicts.dictKey, key), eq(dataDicts.dictRowType, 'ITEM'), isNull(dataDicts.deletedAt)));
      return {
        dictName: catalog.dictName,
        dictKey: catalog.dictKey,
        itemCount: items.length,
        enabledCount: items.filter(i => i.enabled).length,
      };
    }));

    return summary;
  }

  /** 创建字典类目（插入 CATALOG 行，dictRowType 由后端写死） */
  async createType(data: CreateDictTypeDto) {
    const db = getDb();
    const values: Record<string, any> = {
      dictRowType: 'CATALOG',
      dictName: data.dictName,
      dictKey: data.dictKey,
      dictLabel: '',
      dictValue: '',
      sort: 0,
      enabled: true,
    };
    await db.insert(dataDicts).values(values as any);
  }

  /** 创建字典值（插入 ITEM 行，dictRowType 由后端写死） */
  async create(data: SaveDataDictDto) {
    const db = getDb();
    const values: Record<string, any> = {
      dictRowType: 'ITEM',
      dictName: data.dictName || null,
      dictKey: data.dictKey || null,
      dictLabel: data.dictLabel,
      dictValue: data.dictValue,
      sort: data.sort || 0,
      description: data.description || null,
      enabled: data.enabled !== undefined ? data.enabled : true,
    };
    await db.insert(dataDicts).values(values as any);
  }

  /** 更新字典值 */
  async update(id: number, data: Partial<SaveDataDictDto>) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.dictName !== undefined) updateData.dictName = data.dictName;
    if (data.dictKey !== undefined) updateData.dictKey = data.dictKey;
    if (data.dictLabel !== undefined) updateData.dictLabel = data.dictLabel;
    if (data.dictValue !== undefined) updateData.dictValue = data.dictValue;
    if (data.sort !== undefined) updateData.sort = data.sort;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    await db.update(dataDicts).set(updateData).where(eq(dataDicts.id, id));
  }

  /** 删除字典值 */
  async delete(id: number) {
    const db = getDb();
    await db.delete(dataDicts).where(eq(dataDicts.id, id));
  }

  /** 切换字典值启用状态 */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db.select().from(dataDicts).where(eq(dataDicts.id, id)).limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    const setData: Record<string, any> = { enabled: newEnabled, updatedAt: new Date() };
    await db.update(dataDicts).set(setData as any).where(eq(dataDicts.id, id));
    return newEnabled;
  }

  /** 软删除指定 Key 的类目及其下的所有字典值 */
  async deleteByKey(dictKey: string) {
    const db = getDb();
    const setData: Record<string, any> = { deletedAt: new Date(), updatedAt: new Date() };
    await db.update(dataDicts).set(setData as any).where(eq(dataDicts.dictKey, dictKey));
  }

  /** 切换指定 Key 下所有 ITEM 字典值的启用状态 */
  async toggleByKey(dictKey: string) {
    const db = getDb();
    const items = await db.select().from(dataDicts)
      .where(and(eq(dataDicts.dictKey, dictKey), eq(dataDicts.dictRowType, 'ITEM')))
      .limit(1);
    if (items.length === 0) return null;
    const newEnabled = !items[0].enabled;
    const setData: Record<string, any> = { enabled: newEnabled, updatedAt: new Date() };
    await db.update(dataDicts).set(setData as any)
      .where(and(eq(dataDicts.dictKey, dictKey), eq(dataDicts.dictRowType, 'ITEM')));
    return { enabled: newEnabled };
  }

  /** 更新指定 Key 的类目名称（只更新 CATALOG 行） */
  async updateNameByKey(dictKey: string, dictName: string) {
    const db = getDb();
    const setData: Record<string, any> = { dictName, updatedAt: new Date() };
    await db.update(dataDicts).set(setData as any)
      .where(and(eq(dataDicts.dictKey, dictKey), eq(dataDicts.dictRowType, 'CATALOG')));
  }
}

export const dataDictService = new DataDictService();
