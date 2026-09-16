import { eq, and, isNull, like, desc, count, inArray, ne } from 'drizzle-orm';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { conceptBoards, conceptBoardStocks } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import type {
  CreateConceptBoardDto,
  UpdateConceptBoardDto,
  SaveConceptBoardStockDto,
} from '../../../types/index.js';

/** 归一化为 BK**** */
function normalizeBoardCode(raw: unknown): string | null {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return null;
  const m = s.match(/BK\d+/);
  return m ? m[0] : null;
}

/**
 * 概念板块服务 — CRUD + 成分股维护
 */
export class ConceptBoardService {
  /** 批量统计各概念成分股数量 */
  private async countStocksByConceptIds(userId: number, conceptIds: number[]): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (!conceptIds.length) return map;
    const db = getDb();
    const rows = await db
      .select({
        conceptId: conceptBoardStocks.conceptId,
        stockCount: count(),
      })
      .from(conceptBoardStocks)
      .where(and(
        eq(conceptBoardStocks.userId, userId),
        inArray(conceptBoardStocks.conceptId, conceptIds),
      ))
      .groupBy(conceptBoardStocks.conceptId);
    for (const row of rows) {
      map.set(row.conceptId, Number(row.stockCount) || 0);
    }
    return map;
  }

  /**
   * 分页列表（含成分股数量）
   */
  async getList(
    userId: number,
    params: { page?: number; pageSize?: number; name?: string; remark?: string } = {},
  ) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)];
    if (params.name) conditions.push(like(conceptBoards.name, `%${params.name}%`));
    if (params.remark) conditions.push(like(conceptBoards.remark, `%${params.remark}%`));

    const whereClause = and(...conditions);

    const [totalRow] = await db
      .select({ total: count() })
      .from(conceptBoards)
      .where(whereClause);

    const rows = await db
      .select({
        id: conceptBoards.id,
        uuid: conceptBoards.uuid,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        remark: conceptBoards.remark,
        createdAt: conceptBoards.createdAt,
        updatedAt: conceptBoards.updatedAt,
      })
      .from(conceptBoards)
      .where(whereClause)
      .orderBy(desc(conceptBoards.updatedAt))
      .limit(pageSize)
      .offset(offset);

    const countMap = await this.countStocksByConceptIds(userId, rows.map((r) => r.id));
    const list = rows.map((r) => ({
      ...r,
      stockCount: countMap.get(r.id) ?? 0,
    }));

    return {
      list,
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** 按 ID 获取概念（含成分数） */
  async getById(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select({
        id: conceptBoards.id,
        uuid: conceptBoards.uuid,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        remark: conceptBoards.remark,
        createdAt: conceptBoards.createdAt,
        updatedAt: conceptBoards.updatedAt,
      })
      .from(conceptBoards)
      .where(and(
        eq(conceptBoards.id, id),
        eq(conceptBoards.userId, userId),
        isNull(conceptBoards.deletedAt),
      ))
      .limit(1);
    if (!row) return null;
    const countMap = await this.countStocksByConceptIds(userId, [id]);
    return {
      ...row,
      stockCount: countMap.get(id) ?? 0,
    };
  }

  /** 同用户未删概念名是否已存在（excludeId 用于更新时排除自身） */
  private async findDuplicateName(userId: number, name: string, excludeId?: number) {
    const db = getDb();
    const conditions: any[] = [
      eq(conceptBoards.userId, userId),
      eq(conceptBoards.name, name),
      isNull(conceptBoards.deletedAt),
    ];
    if (excludeId != null) {
      conditions.push(ne(conceptBoards.id, excludeId));
    }
    const [row] = await db
      .select({ id: conceptBoards.id })
      .from(conceptBoards)
      .where(and(...conditions))
      .limit(1);
    return row || null;
  }

  /** 按东财板块码查找（未删） */
  async findByBoardCode(userId: number, boardCode: string) {
    const code = normalizeBoardCode(boardCode);
    if (!code) return null;
    const db = getDb();
    const [row] = await db
      .select({
        id: conceptBoards.id,
        uuid: conceptBoards.uuid,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        remark: conceptBoards.remark,
        createdAt: conceptBoards.createdAt,
        updatedAt: conceptBoards.updatedAt,
      })
      .from(conceptBoards)
      .where(and(
        eq(conceptBoards.userId, userId),
        eq(conceptBoards.boardCode, code),
        isNull(conceptBoards.deletedAt),
      ))
      .limit(1);
    return row || null;
  }

  /** 按名称查找（未删） */
  async findByName(userId: number, name: string) {
    const n = String(name || '').trim();
    if (!n) return null;
    const db = getDb();
    const [row] = await db
      .select({
        id: conceptBoards.id,
        uuid: conceptBoards.uuid,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        remark: conceptBoards.remark,
        createdAt: conceptBoards.createdAt,
        updatedAt: conceptBoards.updatedAt,
      })
      .from(conceptBoards)
      .where(and(
        eq(conceptBoards.userId, userId),
        eq(conceptBoards.name, n),
        isNull(conceptBoards.deletedAt),
      ))
      .limit(1);
    return row || null;
  }

  /** 创建概念 */
  async create(userId: number, data: CreateConceptBoardDto) {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('概念名称不能为空');

    const boardCode = normalizeBoardCode(data.boardCode);
    if (boardCode) {
      const byCode = await this.findByBoardCode(userId, boardCode);
      if (byCode) throw new Error(`板块码 ${boardCode} 已存在于概念「${byCode.name}」`);
    }

    const dup = await this.findDuplicateName(userId, name);
    if (dup) throw new Error(`概念「${name}」已存在`);

    const db = getDb();
    const result = await db
      .insert(conceptBoards)
      .values({
        uuid: generateUuid(),
        userId,
        name,
        boardCode,
        remark: data.remark?.trim() || null,
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`概念板块已创建: id=${id}, name=${name}, boardCode=${boardCode || '-'}`);
    return this.getById(userId, id!);
  }

  /** 更新概念 */
  async update(userId: number, id: number, data: UpdateConceptBoardDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('概念板块不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.name !== undefined) {
      const name = String(data.name || '').trim();
      if (!name) throw new Error('概念名称不能为空');
      const dup = await this.findDuplicateName(userId, name, id);
      if (dup) throw new Error(`概念「${name}」已存在`);
      updateData.name = name;
    }
    if (data.boardCode !== undefined) {
      const boardCode = normalizeBoardCode(data.boardCode);
      if (boardCode) {
        const byCode = await this.findByBoardCode(userId, boardCode);
        if (byCode && byCode.id !== id) {
          throw new Error(`板块码 ${boardCode} 已存在于概念「${byCode.name}」`);
        }
      }
      updateData.boardCode = boardCode;
    }
    if (data.remark !== undefined) {
      updateData.remark = data.remark?.trim() || null;
    }

    const db = getDb();
    await db
      .update(conceptBoards)
      .set(updateData)
      .where(and(eq(conceptBoards.id, id), eq(conceptBoards.userId, userId)));

    return this.getById(userId, id);
  }

  /**
   * 热点风向落库：按 boardCode（优先）或名称 upsert 概念，并合并成分股（只增不删）
   */
  async upsertFromHotspot(
    userId: number,
    data: {
      name: string;
      boardCode?: string | null;
      remark?: string | null;
      stocks: SaveConceptBoardStockDto[];
    },
  ): Promise<{ conceptId: number; created: boolean; stocksAdded: number }> {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('概念名称不能为空');
    const boardCode = normalizeBoardCode(data.boardCode);

    let board =
      (boardCode ? await this.findByBoardCode(userId, boardCode) : null)
      || (await this.findByName(userId, name));

    let created = false;
    if (!board) {
      const createdBoard = await this.create(userId, {
        name,
        boardCode,
        remark: data.remark || undefined,
      });
      board = createdBoard!;
      created = true;
    } else {
      await this.update(userId, board.id, {
        name,
        boardCode: boardCode ?? board.boardCode,
        remark: data.remark !== undefined ? (data.remark || undefined) : undefined,
      });
    }

    const stocksAdded = await this.mergeStocks(userId, board.id, data.stocks || []);
    return { conceptId: board.id, created, stocksAdded };
  }

  /** 合并成分股：已存在则更新名称/备注，不存在则新增；不删除旧成分 */
  async mergeStocks(
    userId: number,
    conceptId: number,
    stocks: SaveConceptBoardStockDto[],
  ): Promise<number> {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const db = getDb();
    let added = 0;
    for (const item of stocks || []) {
      const stockCode = String(item.stockCode || '').trim();
      const stockName = String(item.stockName || '').trim();
      if (!stockCode || !stockName) continue;

      const [existing] = await db
        .select({ id: conceptBoardStocks.id })
        .from(conceptBoardStocks)
        .where(and(
          eq(conceptBoardStocks.conceptId, conceptId),
          eq(conceptBoardStocks.stockCode, stockCode),
        ))
        .limit(1);

      if (existing) {
        await db
          .update(conceptBoardStocks)
          .set({
            stockName,
            note: item.note?.trim() || null,
            updatedAt: new Date(),
          })
          .where(eq(conceptBoardStocks.id, existing.id));
      } else {
        await db.insert(conceptBoardStocks).values({
          uuid: generateUuid(),
          conceptId,
          userId,
          stockCode,
          stockName,
          note: item.note?.trim() || null,
        });
        added += 1;
      }
    }

    await db
      .update(conceptBoards)
      .set({ updatedAt: new Date() })
      .where(eq(conceptBoards.id, conceptId));

    return added;
  }

  /** 软删概念 */
  async delete(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('概念板块不存在');

    const db = getDb();
    await db
      .update(conceptBoards)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(conceptBoards.id, id), eq(conceptBoards.userId, userId)));

    logger.info(`概念板块已删除: id=${id}`);
    return { id };
  }

  /** 成分股列表 */
  async getStocks(userId: number, conceptId: number) {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const db = getDb();
    return db
      .select({
        id: conceptBoardStocks.id,
        uuid: conceptBoardStocks.uuid,
        conceptId: conceptBoardStocks.conceptId,
        stockCode: conceptBoardStocks.stockCode,
        stockName: conceptBoardStocks.stockName,
        note: conceptBoardStocks.note,
        createdAt: conceptBoardStocks.createdAt,
        updatedAt: conceptBoardStocks.updatedAt,
      })
      .from(conceptBoardStocks)
      .where(and(
        eq(conceptBoardStocks.conceptId, conceptId),
        eq(conceptBoardStocks.userId, userId),
      ))
      .orderBy(desc(conceptBoardStocks.createdAt));
  }

  /** 添加成分股 */
  async addStock(userId: number, conceptId: number, data: SaveConceptBoardStockDto) {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const stockCode = String(data.stockCode || '').trim();
    const stockName = String(data.stockName || '').trim();
    if (!stockCode || !stockName) throw new Error('股票代码和名称不能为空');

    const db = getDb();
    const [dup] = await db
      .select({ id: conceptBoardStocks.id })
      .from(conceptBoardStocks)
      .where(and(
        eq(conceptBoardStocks.conceptId, conceptId),
        eq(conceptBoardStocks.stockCode, stockCode),
      ))
      .limit(1);
    if (dup) throw new Error(`成分股 ${stockCode} 已存在`);

    const result = await db
      .insert(conceptBoardStocks)
      .values({
        uuid: generateUuid(),
        conceptId,
        userId,
        stockCode,
        stockName,
        note: data.note?.trim() || null,
      })
      .$returningId();

    // 触碰概念更新时间
    await db
      .update(conceptBoards)
      .set({ updatedAt: new Date() })
      .where(eq(conceptBoards.id, conceptId));

    const id = result[0]?.id;
    const [row] = await db
      .select()
      .from(conceptBoardStocks)
      .where(eq(conceptBoardStocks.id, id!))
      .limit(1);
    return row;
  }

  /** 更新成分股 */
  async updateStock(
    userId: number,
    conceptId: number,
    memberId: number,
    data: Partial<SaveConceptBoardStockDto>,
  ) {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const db = getDb();
    const [existing] = await db
      .select()
      .from(conceptBoardStocks)
      .where(and(
        eq(conceptBoardStocks.id, memberId),
        eq(conceptBoardStocks.conceptId, conceptId),
        eq(conceptBoardStocks.userId, userId),
      ))
      .limit(1);
    if (!existing) throw new Error('成分股不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.stockCode !== undefined) {
      const stockCode = String(data.stockCode || '').trim();
      if (!stockCode) throw new Error('股票代码不能为空');
      if (stockCode !== existing.stockCode) {
        const [dup] = await db
          .select({ id: conceptBoardStocks.id })
          .from(conceptBoardStocks)
          .where(and(
            eq(conceptBoardStocks.conceptId, conceptId),
            eq(conceptBoardStocks.stockCode, stockCode),
          ))
          .limit(1);
        if (dup) throw new Error(`成分股 ${stockCode} 已存在`);
      }
      updateData.stockCode = stockCode;
    }
    if (data.stockName !== undefined) {
      const stockName = String(data.stockName || '').trim();
      if (!stockName) throw new Error('股票名称不能为空');
      updateData.stockName = stockName;
    }
    if (data.note !== undefined) {
      updateData.note = data.note?.trim() || null;
    }

    await db
      .update(conceptBoardStocks)
      .set(updateData)
      .where(eq(conceptBoardStocks.id, memberId));

    await db
      .update(conceptBoards)
      .set({ updatedAt: new Date() })
      .where(eq(conceptBoards.id, conceptId));

    const [row] = await db
      .select()
      .from(conceptBoardStocks)
      .where(eq(conceptBoardStocks.id, memberId))
      .limit(1);
    return row;
  }

  /** 删除成分股 */
  async deleteStock(userId: number, conceptId: number, memberId: number) {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const db = getDb();
    const [existing] = await db
      .select({ id: conceptBoardStocks.id })
      .from(conceptBoardStocks)
      .where(and(
        eq(conceptBoardStocks.id, memberId),
        eq(conceptBoardStocks.conceptId, conceptId),
        eq(conceptBoardStocks.userId, userId),
      ))
      .limit(1);
    if (!existing) throw new Error('成分股不存在');

    await db.delete(conceptBoardStocks).where(eq(conceptBoardStocks.id, memberId));
    await db
      .update(conceptBoards)
      .set({ updatedAt: new Date() })
      .where(eq(conceptBoards.id, conceptId));

    return { id: memberId };
  }

  /** 整表替换成分股 */
  async replaceStocks(userId: number, conceptId: number, stocks: SaveConceptBoardStockDto[]) {
    const board = await this.getById(userId, conceptId);
    if (!board) throw new Error('概念板块不存在');

    const normalized: SaveConceptBoardStockDto[] = [];
    const seen = new Set<string>();
    for (const item of stocks || []) {
      const stockCode = String(item.stockCode || '').trim();
      const stockName = String(item.stockName || '').trim();
      if (!stockCode || !stockName) continue;
      if (seen.has(stockCode)) throw new Error(`成分股代码重复：${stockCode}`);
      seen.add(stockCode);
      normalized.push({
        stockCode,
        stockName,
        note: item.note?.trim() || undefined,
      });
    }

    const db = getDb();
    await db.delete(conceptBoardStocks).where(and(
      eq(conceptBoardStocks.conceptId, conceptId),
      eq(conceptBoardStocks.userId, userId),
    ));

    if (normalized.length) {
      await db.insert(conceptBoardStocks).values(
        normalized.map((s) => ({
          uuid: generateUuid(),
          conceptId,
          userId,
          stockCode: s.stockCode,
          stockName: s.stockName,
          note: s.note || null,
        })),
      );
    }

    await db
      .update(conceptBoards)
      .set({ updatedAt: new Date() })
      .where(eq(conceptBoards.id, conceptId));

    return this.getStocks(userId, conceptId);
  }
}

export const conceptBoardService = new ConceptBoardService();
