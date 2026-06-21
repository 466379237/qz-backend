import { eq, and, like, gte, lte, desc, count, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { smsRecords } from '../db/schema.js';
import { computeContentHash } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import type { SmsItem } from '../types/index.js';

/**
 * 短信服务 — 短信存储、幂等去重、查询
 */
export class SmsService {

  /**
   * 保存短信记录（含幂等检查）
   * @param deviceId 设备ID
   * @param smsItem 单条短信
   * @returns { inserted: boolean, record: any }
   */
  async saveSmsRecord(deviceId: string, smsItem: SmsItem) {
    const db = getDb();
    const smsTime = new Date(smsItem.date).toISOString().slice(0, 19).replace('T', ' ');
    const contentHash = computeContentHash(smsItem.address, smsTime, smsItem.body);

    // 幂等检查：contentHash 唯一索引防重
    const existing = await db
      .select()
      .from(smsRecords)
      .where(eq(smsRecords.contentHash, contentHash))
      .limit(1);

    if (existing.length > 0) {
      logger.debug(`短信已存在，跳过: ${contentHash.slice(0, 12)}...`);
      return { inserted: false, record: existing[0] };
    }

    // 判断短信类型
    let smsType: 'TRADE_CONFIRM' | 'MEMBER_SIGNAL' | 'UNKNOWN' = 'UNKNOWN';
    if (smsItem.body.includes('东方财富') || smsItem.body.includes('委托') || smsItem.body.includes('成交')) {
      smsType = 'TRADE_CONFIRM';
    } else if (smsItem.body.includes('信号') || smsItem.body.includes('买入') || smsItem.body.includes('卖出')) {
      smsType = 'MEMBER_SIGNAL';
    }

    const result = await db
      .insert(smsRecords)
      .values({
        deviceId,
        senderPhone: smsItem.address,
        smsContent: smsItem.body,
        smsTime: smsTime,
        smsType: smsType,
        contentHash: contentHash,
        uploadStatus: 'UPLOADED',
        uploadedAt: new Date(),
      })
      .$returningId();

    const recordId = result[0]?.id;
    logger.info(`短信记录已保存: id=${recordId}, smsType=${smsType}`);
    return { inserted: true, record: { id: recordId, smsType, contentHash } };
  }

  /**
   * 查询短信记录列表（分页+筛选）
   */
  async getRecords(params: {
    page?: number;
    pageSize?: number;
    smsType?: string;
    parseStatus?: string;
    startDate?: string;
    endDate?: string;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    // 构建筛选条件
    const conditions = [isNull(smsRecords.deletedAt)];
    if (params.smsType) {
      conditions.push(eq(smsRecords.smsType, params.smsType as any));
    }
    if (params.parseStatus) {
      conditions.push(eq(smsRecords.parseStatus, params.parseStatus as any));
    }
    if (params.startDate) {
      conditions.push(gte(smsRecords.smsTime, params.startDate));
    }
    if (params.endDate) {
      conditions.push(lte(smsRecords.smsTime, params.endDate));
    }

    const where = and(...conditions);

    const totalResult = await db.select({ total: count() }).from(smsRecords).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(smsRecords)
      .where(where)
      .orderBy(desc(smsRecords.smsTime))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 根据ID查询单条短信
   */
  async getRecordById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(smsRecords)
      .where(and(eq(smsRecords.id, id), isNull(smsRecords.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 逻辑删除短信记录
   */
  async deleteRecord(id: number) {
    const db = getDb();
    await db
      .update(smsRecords)
      .set({ deletedAt: new Date(), deletedBy: 'system' })
      .where(eq(smsRecords.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const smsService = new SmsService();
