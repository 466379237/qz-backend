/**
 * 操作记录服务
 * 券商成交明细 Excel 导入存档 + 按日查询（Excel 导入不写股池）
 * 新建复盘「操作记录导入」可按成交日汇总后走完整 uploadSnapshot（更新股池/开关轮）
 */
import { eq, and, desc, count, isNull, gte, lte, like, inArray, asc, gt, lt } from 'drizzle-orm';
import * as XLSX from 'xlsx';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { operationRecords, reviewRecords, holdingSnapshots } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { snapshotService } from '../modules/data-analysis/providers/business/snapshot.provider.js';
import {
  assertConsecutiveTradingDays,
  nextTradingDay,
} from '../utils/tradingDays.js';
import { priceDigitsOf, roundPriceByType } from '../utils/securityType.js';
import type { UploadSnapshotResult } from '../types/index.js';

/** 混合持仓来源 */
export type OpsHoldingSource = 'merged' | 'carry' | 'new';

/** 混合后的单只持股 */
export interface OpsMergedHolding {
  stockCode: string;
  stockName: string;
  quantity: number;
  /** 券商成本价（未摊入资金持有成本） */
  brokerCostPrice: number;
  source: OpsHoldingSource;
}

/** 操作记录混合预检结果 */
export interface OpsMergePreviewResult {
  tradeDate: string;
  prevReviewDate: string | null;
  expectedTradeDate: string | null;
  continuityOk: boolean;
  message: string;
  /** 当日操作明细（原样返回便于前端展示） */
  records: Array<{
    id: number;
    tradeTime: string;
    stockCode: string;
    stockName: string;
    direction: string;
    quantity: number;
    avgPrice: string;
    shareBalance: number | null;
  }>;
  holdings: OpsMergedHolding[];
}

/** 基准持仓（上一复盘日快照还原的券商成本） */
export interface BaselineHolding {
  stockCode: string;
  stockName: string;
  qty: number;
  brokerTotalCost: number;
}

/** 单笔操作（混合用） */
interface OpsTradeRow {
  id: number;
  stockCode: string;
  stockName: string;
  tradeTime: string;
  direction: string;
  quantity: number;
  avgPrice: number;
  amount: number;
  fees: number;
  shareBalance: number | null;
}

/** 合法委托方向 */
const VALID_DIRECTIONS = new Set(['证券买入', '证券卖出']);

/** Excel 表头 → 字段 */
const HEADER_MAP: Record<string, string> = {
  成交日期: 'tradeDate',
  成交时间: 'tradeTime',
  证券代码: 'stockCode',
  证券名称: 'stockName',
  委托方向: 'direction',
  成交数量: 'quantity',
  成交均价: 'avgPrice',
  成交金额: 'amount',
  佣金: 'commission',
  其他费用: 'otherFee',
  印花税: 'stampTax',
  过户费: 'transferFee',
  资金余额: 'cashBalance',
  股份余额: 'shareBalance',
};

/** 解析后的单行 */
interface ParsedRow {
  tradeDate: string;
  tradeTime: string;
  stockCode: string;
  stockName: string;
  direction: string;
  quantity: number;
  avgPrice: string;
  amount: string;
  commission: string;
  otherFee: string;
  stampTax: string;
  transferFee: string;
  cashBalance: string | null;
  shareBalance: number | null;
}

/** 去重指纹 */
function fingerprint(row: {
  tradeDate: string;
  tradeTime: string;
  stockCode: string;
  direction: string;
  quantity: number;
  avgPrice: string | number;
}): string {
  return [
    String(row.tradeDate).slice(0, 10),
    normalizeTime(String(row.tradeTime)),
    String(row.stockCode).trim(),
    String(row.direction).trim(),
    String(row.quantity),
    normalizeDecimal(row.avgPrice, row.stockCode),
  ].join('|');
}

/** 规范化时间为 HH:mm:ss */
function normalizeTime(value: string): string {
  const raw = value.trim();
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(raw)) {
    const [h, m, s] = raw.split(':');
    return `${h.padStart(2, '0')}:${m}:${s}`;
  }
  if (/^\d{1,2}:\d{2}$/.test(raw)) {
    const [h, m] = raw.split(':');
    return `${h.padStart(2, '0')}:${m}:00`;
  }
  return raw;
}

/**
 * 规范化小数比较用字符串
 * 精度必须与落库口径一致（股票 2 位 / ETF·转债 3 位），否则去重指纹会因精度不一致而失效
 */
function normalizeDecimal(value: string | number, code?: string | number | null): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toFixed(priceDigitsOf(code));
}

/** 生成导入批次号 yyyyMMddHHmmss */
function generateBatchId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/** 将 Excel 单元格值转为日期 YYYY-MM-DD */
function toDateString(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const s = String(value).trim();
  // Excel 序列日（数字）
  if (/^\d+(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      const utc = Math.round((serial - 25569) * 86400 * 1000);
      const d = new Date(utc);
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    }
  }
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  return null;
}

function toNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function toDecimalString(value: unknown, scale: number): string {
  const n = toNumber(value);
  if (n == null) return (0).toFixed(scale);
  return n.toFixed(scale);
}

/**
 * 从 Excel Buffer 解析操作记录行
 */
function parseExcelBuffer(buffer: Buffer): { rows: ParsedRow[]; invalid: number } {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('Excel 中没有工作表');
  }
  const sheet = workbook.Sheets[sheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: null,
    raw: false,
  });

  if (rawRows.length === 0) {
    throw new Error('Excel 无数据行，请确认表头与样例一致');
  }

  // 校验至少包含关键表头
  const firstKeys = Object.keys(rawRows[0] || {}).map((k) => k.trim());
  if (!firstKeys.includes('成交日期')) {
    throw new Error('缺少表头「成交日期」，请使用券商成交明细格式');
  }

  const rows: ParsedRow[] = [];
  let invalid = 0;

  for (const raw of rawRows) {
    const mapped: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(raw)) {
      const field = HEADER_MAP[key.trim()];
      if (field) mapped[field] = val;
    }

    const tradeDate = toDateString(mapped.tradeDate);
    const direction = String(mapped.direction ?? '').trim();
    const stockCode = String(mapped.stockCode ?? '').trim();
    const quantity = toNumber(mapped.quantity);
    const avgPriceNum = toNumber(mapped.avgPrice);
    const amountNum = toNumber(mapped.amount);

    if (
      !tradeDate ||
      !VALID_DIRECTIONS.has(direction) ||
      !stockCode ||
      quantity == null ||
      avgPriceNum == null ||
      amountNum == null
    ) {
      invalid += 1;
      continue;
    }

    const tradeTime = normalizeTime(String(mapped.tradeTime ?? '00:00:00'));
    const shareBalanceNum = toNumber(mapped.shareBalance);
    const cashBalanceNum = toNumber(mapped.cashBalance);

    rows.push({
      tradeDate,
      tradeTime,
      stockCode,
      stockName: String(mapped.stockName ?? '').trim() || stockCode,
      direction,
      quantity: Math.trunc(quantity),
      avgPrice: roundPriceByType(avgPriceNum, stockCode),
      amount: amountNum.toFixed(2),
      commission: toDecimalString(mapped.commission, 2),
      otherFee: toDecimalString(mapped.otherFee, 2),
      stampTax: toDecimalString(mapped.stampTax, 2),
      transferFee: toDecimalString(mapped.transferFee, 2),
      cashBalance: cashBalanceNum == null ? null : cashBalanceNum.toFixed(2),
      shareBalance: shareBalanceNum == null ? null : Math.trunc(shareBalanceNum),
    });
  }

  return { rows, invalid };
}

export class OperationRecordService {
  /**
   * 分页查询操作记录
   */
  async list(
    userId: number,
    params: {
      tradeDate?: string;
      startDate?: string;
      endDate?: string;
      stockCode?: string;
      direction?: string;
      page?: number;
      pageSize?: number;
    },
  ) {
    const db = getDb();
    const page = params.page && params.page > 0 ? params.page : 1;
    const pageSize = params.pageSize && params.pageSize > 0 ? Math.min(params.pageSize, 200) : 10;
    const offset = (page - 1) * pageSize;

    const conditions = [eq(operationRecords.userId, userId), isNull(operationRecords.deletedAt)];

    if (params.startDate && params.endDate) {
      conditions.push(gte(operationRecords.tradeDate, params.startDate));
      conditions.push(lte(operationRecords.tradeDate, params.endDate));
    } else if (params.tradeDate) {
      conditions.push(eq(operationRecords.tradeDate, params.tradeDate));
    } else {
      // 默认当天
      const today = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const tradeDate = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
      conditions.push(eq(operationRecords.tradeDate, tradeDate));
    }

    if (params.stockCode) {
      conditions.push(like(operationRecords.stockCode, `%${params.stockCode.trim()}%`));
    }
    if (params.direction) {
      conditions.push(eq(operationRecords.direction, params.direction));
    }

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(operationRecords).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(operationRecords)
      .where(where)
      .orderBy(desc(operationRecords.tradeDate), desc(operationRecords.tradeTime), desc(operationRecords.id))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 导入 Excel（multipart 文件 Buffer）
   */
  async importFromExcel(userId: number, buffer: Buffer) {
    const { rows, invalid } = parseExcelBuffer(buffer);
    if (rows.length === 0) {
      throw new Error(invalid > 0 ? `没有可导入的有效行（跳过 ${invalid} 行）` : '没有可导入的数据');
    }

    const db = getDb();
    const dates = [...new Set(rows.map((r) => r.tradeDate))];
    const existing = await db
      .select({
        tradeDate: operationRecords.tradeDate,
        tradeTime: operationRecords.tradeTime,
        stockCode: operationRecords.stockCode,
        direction: operationRecords.direction,
        quantity: operationRecords.quantity,
        avgPrice: operationRecords.avgPrice,
      })
      .from(operationRecords)
      .where(
        and(
          eq(operationRecords.userId, userId),
          isNull(operationRecords.deletedAt),
          inArray(operationRecords.tradeDate, dates),
        ),
      );

    const existingSet = new Set(
      existing.map((r) =>
        fingerprint({
          tradeDate: String(r.tradeDate).slice(0, 10),
          tradeTime: r.tradeTime,
          stockCode: r.stockCode,
          direction: r.direction,
          quantity: r.quantity,
          avgPrice: String(r.avgPrice),
        }),
      ),
    );

    const batchId = generateBatchId();
    const now = new Date();
    const toInsert: any[] = [];
    let skipped = invalid;

    for (const row of rows) {
      const fp = fingerprint(row);
      if (existingSet.has(fp)) {
        skipped += 1;
        continue;
      }
      existingSet.add(fp);
      toInsert.push({
        uuid: generateUuid(),
        userId,
        importBatchId: batchId,
        tradeDate: row.tradeDate,
        tradeTime: row.tradeTime,
        stockCode: row.stockCode,
        stockName: row.stockName.slice(0, 32),
        direction: row.direction,
        quantity: row.quantity,
        avgPrice: row.avgPrice,
        amount: row.amount,
        commission: row.commission,
        otherFee: row.otherFee,
        stampTax: row.stampTax,
        transferFee: row.transferFee,
        cashBalance: row.cashBalance,
        shareBalance: row.shareBalance,
        createdAt: now,
      } as any);
    }

    if (toInsert.length > 0) {
      // 分批插入，避免单次过大
      const chunkSize = 100;
      for (let i = 0; i < toInsert.length; i += chunkSize) {
        await db.insert(operationRecords).values(toInsert.slice(i, i + chunkSize));
      }
    }

    logger.info(
      `操作记录导入完成 userId=${userId} batchId=${batchId} imported=${toInsert.length} skipped=${skipped}`,
    );

    return {
      imported: toInsert.length,
      skipped,
      batchId: toInsert.length > 0 ? batchId : '',
    };
  }

  /**
   * 按 id 列表物理删除（数据不保留）
   */
  async hardDeleteByIds(userId: number, ids: number[]) {
    const uniqueIds = [...new Set(ids.filter((id) => Number.isFinite(id) && id > 0))];
    if (uniqueIds.length === 0) {
      return { deleted: 0 };
    }

    const db = getDb();
    const where = and(
      eq(operationRecords.userId, userId),
      inArray(operationRecords.id, uniqueIds),
    );
    const totalResult = await db.select({ total: count() }).from(operationRecords).where(where);
    const deleted = totalResult[0]?.total || 0;
    if (deleted === 0) {
      return { deleted: 0 };
    }

    await db.delete(operationRecords).where(where);
    logger.info(`操作记录硬删 userId=${userId} ids=${uniqueIds.join(',')} deleted=${deleted}`);
    return { deleted };
  }

  /**
   * 按导入批次物理删除（数据不保留）
   */
  async hardDeleteBatch(userId: number, batchId: string) {
    const db = getDb();
    const where = and(
      eq(operationRecords.userId, userId),
      eq(operationRecords.importBatchId, batchId),
    );
    const totalResult = await db.select({ total: count() }).from(operationRecords).where(where);
    const deleted = totalResult[0]?.total || 0;
    if (deleted === 0) {
      return { deleted: 0, batchId };
    }

    await db.delete(operationRecords).where(where);
    logger.info(`操作记录按批次硬删 userId=${userId} batchId=${batchId} deleted=${deleted}`);
    return { deleted, batchId };
  }

  /**
   * 查询用户最近一次复盘日期（YYYY-MM-DD）
   */
  private async getLatestReviewDate(userId: number): Promise<string | null> {
    const db = getDb();
    const rows = await db
      .select({ reviewTime: reviewRecords.reviewTime })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .orderBy(desc(reviewRecords.reviewTime), desc(reviewRecords.id))
      .limit(1);
    if (rows.length === 0) return null;
    const rt = rows[0].reviewTime;
    if (rt instanceof Date) {
      const y = rt.getFullYear();
      const m = String(rt.getMonth() + 1).padStart(2, '0');
      const d = String(rt.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return String(rt).slice(0, 10);
  }

  /**
   * 查询 tradeDate 之前最近一次复盘日期（YYYY-MM-DD）
   *
   * 为什么需要：买入计划检测可能在「当前复盘已创建」之后重跑，
   * getLatestReviewDate() 会返回当天、导致连续性校验自我比较失败；
   * 这里只取严格早于成交日的复盘，保证重复检测可执行。
   */
  async getLatestReviewDateBefore(userId: number, tradeDate: string): Promise<string | null> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
      throw new Error('成交日期格式无效，应为 YYYY-MM-DD');
    }
    const db = getDb();
    const rows = await db
      .select({ reviewTime: reviewRecords.reviewTime })
      .from(reviewRecords)
      .where(and(
        eq(reviewRecords.userId, userId),
        isNull(reviewRecords.deletedAt),
        lt(reviewRecords.reviewTime, new Date(`${tradeDate}T00:00:00`)),
      ))
      .orderBy(desc(reviewRecords.reviewTime), desc(reviewRecords.id))
      .limit(1);
    if (rows.length === 0) return null;
    const rt = rows[0].reviewTime;
    if (rt instanceof Date) {
      const y = rt.getFullYear();
      const m = String(rt.getMonth() + 1).padStart(2, '0');
      const d = String(rt.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return String(rt).slice(0, 10);
  }

  /**
   * 对外暴露「某日基准持仓」读取（只读）
   * 用途：买入计划检测需要判断「该标的是上一复盘已持有还是新增」，
   * 复用既有快照还原口径，避免在检测服务里另写一套成本/数量推算。
   */
  async loadBaselineHoldingsForDate(
    userId: number,
    prevReviewDate: string | null,
  ): Promise<Map<string, BaselineHolding>> {
    if (!prevReviewDate) return new Map();
    return this.loadBaselineHoldings(userId, prevReviewDate);
  }

  /**
   * 加载上一复盘日的基准持仓（还原券商成本，剔除资金持有成本摊入）
   */
  private async loadBaselineHoldings(
    userId: number,
    prevReviewDate: string,
  ): Promise<Map<string, BaselineHolding>> {
    const db = getDb();
    const dayStart = new Date(`${prevReviewDate}T00:00:00`);
    const dayEnd = new Date(`${prevReviewDate}T23:59:59`);

    const snaps = await db
      .select({
        stockCode: holdingSnapshots.stockCode,
        stockName: holdingSnapshots.stockName,
        quantity: holdingSnapshots.quantity,
        totalCost: holdingSnapshots.totalCost,
        roundHoldingCost: holdingSnapshots.roundHoldingCost,
        snapshotDate: holdingSnapshots.snapshotDate,
        id: holdingSnapshots.id,
      })
      .from(holdingSnapshots)
      .where(
        and(
          eq(holdingSnapshots.userId, userId),
          gte(holdingSnapshots.snapshotDate, dayStart),
          lte(holdingSnapshots.snapshotDate, dayEnd),
          gt(holdingSnapshots.quantity, 0),
        ),
      )
      .orderBy(asc(holdingSnapshots.snapshotDate), asc(holdingSnapshots.id));

    // 同日同股保留最后一条
    const map = new Map<string, BaselineHolding>();
    for (const s of snaps) {
      const qty = Number(s.quantity) || 0;
      if (qty <= 0) continue;
      const totalCost = Number(s.totalCost) || 0;
      const roundHoldingCost = Number(s.roundHoldingCost) || 0;
      // 防利滚利：券商总成本 = 快照总成本 - 本轮资金持有成本
      const brokerTotalCost = Math.max(
        Math.round((totalCost - roundHoldingCost) * 100) / 100,
        0,
      );
      map.set(s.stockCode, {
        stockCode: s.stockCode,
        stockName: s.stockName,
        qty,
        brokerTotalCost,
      });
    }
    return map;
  }

  /**
   * 加载某成交日的全部操作记录（按时间升序）
   */
  private async loadOpsTradesForDate(
    userId: number,
    tradeDate: string,
  ): Promise<OpsTradeRow[]> {
    const db = getDb();
    const rows = await db
      .select({
        id: operationRecords.id,
        stockCode: operationRecords.stockCode,
        stockName: operationRecords.stockName,
        tradeTime: operationRecords.tradeTime,
        direction: operationRecords.direction,
        quantity: operationRecords.quantity,
        avgPrice: operationRecords.avgPrice,
        amount: operationRecords.amount,
        commission: operationRecords.commission,
        otherFee: operationRecords.otherFee,
        stampTax: operationRecords.stampTax,
        transferFee: operationRecords.transferFee,
        shareBalance: operationRecords.shareBalance,
      })
      .from(operationRecords)
      .where(
        and(
          eq(operationRecords.userId, userId),
          eq(operationRecords.tradeDate, tradeDate),
          isNull(operationRecords.deletedAt),
        ),
      )
      .orderBy(asc(operationRecords.tradeTime), asc(operationRecords.id));

    return rows.map((r) => {
      const fees =
        (Number(r.commission) || 0) +
        (Number(r.otherFee) || 0) +
        (Number(r.stampTax) || 0) +
        (Number(r.transferFee) || 0);
      return {
        id: r.id,
        stockCode: r.stockCode,
        stockName: r.stockName,
        tradeTime: r.tradeTime,
        direction: r.direction,
        quantity: Number(r.quantity) || 0,
        avgPrice: Number(r.avgPrice) || 0,
        amount: Number(r.amount) || 0,
        fees: Math.round(fees * 100) / 100,
        shareBalance: r.shareBalance == null ? null : Number(r.shareBalance),
      };
    });
  }

  /**
   * 对单只股票按时序应用买卖，计算混合后数量与券商总成本
   */
  private applyTradesToHolding(
    baseline: BaselineHolding | undefined,
    trades: OpsTradeRow[],
  ): { qty: number; brokerTotalCost: number; stockName: string } {
    let qty = baseline?.qty ?? 0;
    let brokerTotalCost = baseline?.brokerTotalCost ?? 0;
    let stockName = baseline?.stockName || trades[0]?.stockName || '';
    let lastShareBalance: number | null = null;

    for (const t of trades) {
      stockName = t.stockName || stockName;
      const isBuy = t.direction === '证券买入';
      const isSell = t.direction === '证券卖出';
      const tradeQty = Math.abs(t.quantity);

      if (isBuy && tradeQty > 0) {
        // 买入：成交金额 + 费用并入总成本
        const addCost = Math.round((t.amount + t.fees) * 100) / 100;
        brokerTotalCost = Math.round((brokerTotalCost + addCost) * 100) / 100;
        qty += tradeQty;
      } else if (isSell && tradeQty > 0) {
        if (qty <= 0) {
          // 无持仓却卖出：仅记录股份余额，不调整成本
          logger.warn(
            `操作记录混合：${t.stockCode} 在无持仓时出现卖出 id=${t.id}，跳过成本调整`,
          );
        } else {
          const sellQty = Math.min(tradeQty, qty);
          // 按股数剥离已卖部分成本
          brokerTotalCost = Math.round((brokerTotalCost * (qty - sellQty) / qty) * 100) / 100;
          qty -= sellQty;
          if (qty > 0) {
            // 卖出费用均摊到剩余持仓
            brokerTotalCost = Math.round((brokerTotalCost + t.fees) * 100) / 100;
          } else {
            brokerTotalCost = 0;
          }
        }
      }

      if (t.shareBalance != null) {
        lastShareBalance = t.shareBalance;
      }
    }

    // 最终数量以最后非空股份余额为准
    if (lastShareBalance != null) {
      const diff = Math.abs(lastShareBalance - qty);
      if (diff > 1) {
        logger.warn(
          `操作记录混合：${trades[0]?.stockCode} 推算数量=${qty} 与股份余额=${lastShareBalance} 偏差 ${diff}，以股份余额为准`,
        );
      }
      if (lastShareBalance <= 0) {
        qty = 0;
        brokerTotalCost = 0;
      } else if (qty > 0 && lastShareBalance !== qty) {
        // 按比例缩放总成本以匹配股份余额
        brokerTotalCost = Math.round((brokerTotalCost * lastShareBalance / qty) * 100) / 100;
        qty = lastShareBalance;
      } else {
        qty = lastShareBalance;
        if (qty <= 0) brokerTotalCost = 0;
      }
    }

    return { qty, brokerTotalCost, stockName };
  }

  /**
   * 构建混合后持股清单（含无成交结转）
   */
  private buildMergedHoldings(
    baseline: Map<string, BaselineHolding>,
    trades: OpsTradeRow[],
  ): OpsMergedHolding[] {
    const tradesByCode = new Map<string, OpsTradeRow[]>();
    for (const t of trades) {
      const list = tradesByCode.get(t.stockCode) || [];
      list.push(t);
      tradesByCode.set(t.stockCode, list);
    }

    const result: OpsMergedHolding[] = [];
    const processed = new Set<string>();

    for (const [code, codeTrades] of tradesByCode) {
      processed.add(code);
      const base = baseline.get(code);
      const { qty, brokerTotalCost, stockName } = this.applyTradesToHolding(base, codeTrades);

      if (qty <= 0) {
        // 清仓：不写入 CSV，由 uploadSnapshot.handleUnuploadedStocks 关轮
        continue;
      }

      if (!base && qty > 0) {
        // 新股：必须至少有一笔买入，否则无法定价
        const hasBuy = codeTrades.some((t) => t.direction === '证券买入');
        if (!hasBuy || brokerTotalCost <= 0) {
          throw new Error(
            `股票 ${code}（${stockName}）无上一复盘持仓且当日无有效买入，无法计算成本；请先用文本粘贴建立基准持仓`,
          );
        }
      }

      const brokerCostPrice = Number(roundPriceByType(brokerTotalCost / qty, code));
      result.push({
        stockCode: code,
        stockName,
        quantity: qty,
        brokerCostPrice,
        source: base ? 'merged' : 'new',
      });
    }

    // 无成交股票：结转上一复盘持仓
    for (const [code, base] of baseline) {
      if (processed.has(code)) continue;
      if (base.qty <= 0) continue;
      const brokerCostPrice = Number(roundPriceByType(base.brokerTotalCost / base.qty, code));
      result.push({
        stockCode: code,
        stockName: base.stockName,
        quantity: base.qty,
        brokerCostPrice,
        source: 'carry',
      });
    }

    result.sort((a, b) => a.stockCode.localeCompare(b.stockCode));
    return result;
  }

  /**
   * 执行连续性校验 + 成本混合（预检与上传共用）
   *
   * @param options.prevReviewDate 显式指定「上一复盘日」；缺省读最近一次复盘。
   *   买入计划检测在「本次复盘已创建」后重跑时，必须传入早于成交日的复盘日，
   *   否则会拿当天与自己比较，连续性校验必然失败。
   */
  async buildOpsMergePreview(
    userId: number,
    tradeDate: string,
    options?: { prevReviewDate?: string | null },
  ): Promise<OpsMergePreviewResult> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
      throw new Error('成交日期格式无效，应为 YYYY-MM-DD');
    }

    const prevReviewDate = options?.prevReviewDate !== undefined
      ? options.prevReviewDate
      : await this.getLatestReviewDate(userId);
    let expectedTradeDate: string | null = null;
    let continuityOk = true;
    let message = '';

    if (prevReviewDate) {
      expectedTradeDate = nextTradingDay(prevReviewDate);
      const err = assertConsecutiveTradingDays(prevReviewDate, tradeDate);
      if (err) {
        continuityOk = false;
        message = err;
      } else {
        message = `已与上一复盘日 ${prevReviewDate} 混合计算成本`;
      }
    } else {
      message = '无上一复盘记录，将仅用当日买入重建成本（建议先文本粘贴打底）';
    }

    const trades = await this.loadOpsTradesForDate(userId, tradeDate);
    const records = trades.map((t) => ({
      id: t.id,
      tradeTime: t.tradeTime,
      stockCode: t.stockCode,
      stockName: t.stockName,
      direction: t.direction,
      quantity: t.quantity,
      avgPrice: roundPriceByType(t.avgPrice, t.stockCode),
      shareBalance: t.shareBalance,
    }));

    if (trades.length === 0) {
      return {
        tradeDate,
        prevReviewDate,
        expectedTradeDate,
        continuityOk,
        message: continuityOk
          ? `成交日期 ${tradeDate} 没有操作记录`
          : message,
        records: [],
        holdings: [],
      };
    }

    // 连续性失败时仍尝试混合（便于预览），但上传会硬拦截
    const baseline = prevReviewDate
      ? await this.loadBaselineHoldings(userId, prevReviewDate)
      : new Map<string, BaselineHolding>();

    let holdings: OpsMergedHolding[] = [];
    try {
      holdings = this.buildMergedHoldings(baseline, trades);
      if (holdings.length === 0 && continuityOk) {
        message = `混合后无剩余持仓（可能已全部卖出）`;
      }
    } catch (e: any) {
      // 混合失败与交易日连续性无关，单独用 message 说明
      message = e.message || '混合计算失败';
      holdings = [];
    }

    return {
      tradeDate,
      prevReviewDate,
      expectedTradeDate,
      continuityOk,
      message,
      records,
      holdings,
    };
  }

  /**
   * 按成交日与上一复盘持仓混合成本后，走完整 uploadSnapshot
   * @param overwrite 透传 uploadSnapshot：true=覆盖同日旧批次；false=同日存在则抛 4092；undefined=不校验
   *
   * ★ 数据隔离注释：
   *   本方法所有内部读取（getLatestReviewDate / loadBaselineHoldings / loadOpsTradesForDate）
   *   以及最终调用的 snapshotService.uploadSnapshot、findBatchesByDate、checkSnapshotDate
   *   全部使用入参 userId（来源于 JWT 解析）作为查询 WHERE 条件，确保操作记录、快照、复盘
   *   在多账号间完全独立。若出现跨账号数据，优先排查前端 token 串号（localStorage 残留）。
   */
  async uploadSnapshotFromTradeDate(
    userId: number,
    tradeDate: string,
    title?: string,
    overwrite?: boolean,
    newListingCodes?: string[],
  ): Promise<UploadSnapshotResult> {
    const preview = await this.buildOpsMergePreview(userId, tradeDate);

    if (!preview.continuityOk) {
      throw new Error(preview.message || '连续交易日校验未通过');
    }
    if (preview.records.length === 0) {
      throw new Error(`成交日期 ${tradeDate} 没有操作记录`);
    }
    if (preview.holdings.length === 0) {
      const msg = preview.message || '';
      // 混合失败（无法定价等）优先抛原错误；否则按无剩余持仓处理
      if (msg.includes('无法计算') || msg.includes('混合计算失败') || msg.includes('文本粘贴')) {
        throw new Error(msg);
      }
      throw new Error(`成交日期 ${tradeDate} 混合后无剩余持仓，无法上传快照`);
    }

    const lines = ['代码,名称,数量,最新价,成本价'];
    for (const item of preview.holdings) {
      const priceStr = roundPriceByType(item.brokerCostPrice, item.stockCode);
      lines.push(
        `${item.stockCode},${item.stockName},${item.quantity},${priceStr},${priceStr}`,
      );
    }
    const content = lines.join('\n');

    logger.info(
      `操作记录混合上传快照 userId=${userId} tradeDate=${tradeDate} ` +
        `prev=${preview.prevReviewDate || '无'} stocks=${preview.holdings.length} ` +
        `carry=${preview.holdings.filter((h) => h.source === 'carry').length}` +
        ` overwrite=${String(overwrite)}`
    );

    return snapshotService.uploadSnapshot(userId, content, tradeDate, title, overwrite, newListingCodes);
  }
}

export const operationRecordService = new OperationRecordService();
