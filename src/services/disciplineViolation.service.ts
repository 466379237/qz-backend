/**
 * 违纪记录服务（P0：只提醒，不阻断复盘）
 *
 * 状态流转：PENDING → ACKNOWLEDGED / DISMISSED / WAIVED；
 * 「忽略并设为新基数」用于把合法加仓吸收进基数，避免同一笔增量每天重复提醒。
 */
import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { disciplineViolations, stockPool } from '../db/schema.js';
import {
  BASELINE_SOURCE,
  DISCIPLINE_SEVERITY,
  DISCIPLINE_STATUS,
  type DisciplineStatus,
} from '../constants/buyPlanParams.js';
import { buyPlanBaselineService } from './buyPlanBaseline.service.js';

export type DisciplineViolationRow = typeof disciplineViolations.$inferSelect;

const ALLOWED_STATUS: DisciplineStatus[] = [
  DISCIPLINE_STATUS.ACKNOWLEDGED,
  DISCIPLINE_STATUS.DISMISSED,
  DISCIPLINE_STATUS.WAIVED,
];

function dateKeyBefore(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - Math.max(1, days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const disciplineViolationService = {
  /** 列表：按日期/状态/标的/严重级别筛选 */
  async list(userId: number, filter: {
    tradeDate?: string;
    status?: string;
    stockCode?: string;
    severity?: string;
  } = {}): Promise<DisciplineViolationRow[]> {
    const db = getDb();
    return db
      .select()
      .from(disciplineViolations)
      .where(and(
        eq(disciplineViolations.userId, userId),
        isNull(disciplineViolations.deletedAt),
        filter.tradeDate ? eq(disciplineViolations.tradeDate, filter.tradeDate) : undefined,
        filter.status ? eq(disciplineViolations.status, filter.status) : undefined,
        filter.stockCode ? eq(disciplineViolations.stockCode, filter.stockCode) : undefined,
        filter.severity ? eq(disciplineViolations.severity, filter.severity) : undefined,
      ))
      .orderBy(desc(disciplineViolations.tradeDate), desc(disciplineViolations.id))
      .limit(200);
  },

  /** 统计：只统计 WARN（INFO 是提示，不算违纪次数） */
  async summary(userId: number, days = 30) {
    const db = getDb();
    const from = dateKeyBefore(days);
    const rows = await db
      .select()
      .from(disciplineViolations)
      .where(and(
        eq(disciplineViolations.userId, userId),
        isNull(disciplineViolations.deletedAt),
        gte(disciplineViolations.tradeDate, from),
        eq(disciplineViolations.severity, DISCIPLINE_SEVERITY.WARN),
      ));

    const byType = new Map<string, number>();
    const byStock = new Map<string, { stockCode: string; stockName: string; count: number }>();
    let pending = 0;
    for (const row of rows) {
      byType.set(row.violationType, (byType.get(row.violationType) ?? 0) + 1);
      const key = row.stockCode;
      const item = byStock.get(key) ?? { stockCode: row.stockCode, stockName: row.stockName, count: 0 };
      item.count += 1;
      byStock.set(key, item);
      if (row.status === DISCIPLINE_STATUS.PENDING) pending += 1;
    }

    return {
      days,
      from,
      total: rows.length,
      pending,
      byType: [...byType.entries()].map(([type, total]) => ({ type, total })),
      topStocks: [...byStock.values()].sort((a, b) => b.count - a.count).slice(0, 5),
    };
  },

  /**
   * 状态流转
   *
   * @param input.adoptBaseline 为 true 时把当前持仓数量设为新基数（吸收合法加仓）
   */
  async updateStatus(userId: number, id: number, input: {
    status: string;
    note?: string | null;
    adoptBaseline?: boolean;
  }): Promise<DisciplineViolationRow> {
    const status = String(input.status ?? '').toUpperCase();
    if (!(ALLOWED_STATUS as string[]).includes(status)) {
      throw new Error('仅支持标记为已查看 / 忽略 / 豁免');
    }

    const db = getDb();
    const [existing] = await db
      .select()
      .from(disciplineViolations)
      .where(and(
        eq(disciplineViolations.id, Number(id)),
        eq(disciplineViolations.userId, userId),
        isNull(disciplineViolations.deletedAt),
      ))
      .limit(1);
    if (!existing) throw new Error('违纪记录不存在');

    if (input.adoptBaseline) {
      const [pool] = await db
        .select({ quantity: stockPool.quantity, stockName: stockPool.stockName })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, existing.stockCode),
          isNull(stockPool.deletedAt),
        ))
        .limit(1);
      const qty = Number(pool?.quantity) || 0;
      if (qty <= 0) throw new Error('该股票当前无持仓，无法设为基数');
      const { baselineTradeDate } = buyPlanBaselineService.todayKey();
      await buyPlanBaselineService.upsertBaseline({
        userId,
        stockCode: existing.stockCode,
        stockName: pool?.stockName || existing.stockName,
        baselineQty: qty,
        baselineShareBalance: qty,
        baselineTradeDate,
        baselineSource: BASELINE_SOURCE.MANUAL,
        note: '由违纪提醒「设为新基数」生成',
      });
    }

    await db.update(disciplineViolations).set({
      status,
      note: input.note === undefined ? existing.note : input.note,
      updatedAt: new Date(),
    }).where(eq(disciplineViolations.id, existing.id));

    const [fresh] = await db
      .select()
      .from(disciplineViolations)
      .where(eq(disciplineViolations.id, existing.id))
      .limit(1);
    return fresh;
  },
};
