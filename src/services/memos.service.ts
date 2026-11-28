import { eq, and, isNull, like, or, desc, asc, count, sql, inArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { memos, memoTargets } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateMemoDto, UpdateMemoDto, MemoListQuery, MemoTargetDto } from '../types/index.js';
import type { ReviewMemo } from '../modules/ai-workflow/reviewMemoContext.js';

/**
 * 备忘录服务 — CRUD（软删除）+ 复盘相关性筛选
 *
 * 备忘录用于记录「可能影响股票交易的事件」（政策 / 事件 / 资金面 / 风险等），
 * 支持事件生效日期区间、影响方向与说明、影响标的（股票/板块可多选）。
 * 复盘时由 listRelevantForReview 只挑「命中复盘日期 + 持仓股/持仓板块」的备忘注入智能体。
 */
const MEMO_RULE_TYPES = ['SEASONAL', 'EVENT', 'POLICY', 'CAPITAL', 'RISK', 'OTHER'];
const MEMO_ACTIONS = ['BUY', 'WATCH', 'SELL'];
const MEMO_IMPACT_DIRECTIONS = ['POSITIVE', 'NEGATIVE', 'NEUTRAL'];

/** 服务层内部归一化后的标的（targetName 一律补成非空串，便于展示与匹配） */
type NormalizedTarget = {
  targetType: 'STOCK' | 'SECTOR';
  targetCode: string;
  targetName: string;
};

export class MemoService {
  /** 列表（可选按 keyword / 优先级 / 规则类型 / 月份 / 动作过滤，简单分页，createdAt 倒序） */
  async getList(userId: number, query: MemoListQuery = {}) {
    const db = getDb();
    const page = query.page || 1;
    const pageSize = query.pageSize || 50;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(memos.userId, userId), isNull(memos.deletedAt)];
    if (query.priority) {
      conditions.push(eq(memos.priority, query.priority));
    }
    if (query.ruleType) {
      conditions.push(eq(memos.ruleType, query.ruleType));
    }
    if (query.action) {
      conditions.push(eq(memos.action, query.action));
    }
    if (query.month) {
      // months 为逗号分隔的月份集合，FIND_IN_SET 判断是否命中该月
      conditions.push(sql`FIND_IN_SET(${query.month}, ${memos.months})`);
    }
    if (query.keyword) {
      const kw = `%${String(query.keyword).trim()}%`;
      conditions.push(or(
        like(memos.title, kw),
        like(memos.content, kw),
        like(memos.stockName, kw),
        like(memos.sectorName, kw),
      ));
    }
    const where = and(...conditions);

    const [totalRow] = await db
      .select({ total: count() })
      .from(memos)
      .where(where);
    const rows = await db
      .select()
      .from(memos)
      .where(where)
      .orderBy(desc(memos.createdAt))
      .limit(pageSize)
      .offset(offset);

    const targetsMap = await this.loadTargets(rows.map((row) => row.id));
    return {
      list: rows.map((row) => this.toMemo(row, targetsMap.get(row.id) || [])),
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

    const targets = this.normalizeTargets(data.targets, data.stockCode, data.stockName, data.sectorName);
    const dates = this.normalizeEventDates(data.eventStartDate, data.eventEndDate);
    // 去重护栏：同用户同标题（规范化）+同事件起始日已存在则返回既有行，避免重复插入
    const normTitle = (s: string) => String(s || '').toLowerCase().replace(/[\s\p{P}]+/gu, '');
    const startKey = dates.startDate ? String(dates.startDate).slice(0, 10) : '';
    const existingRows = await getDb()
      .select({ id: memos.id, title: memos.title, eventStartDate: memos.eventStartDate })
      .from(memos)
      .where(and(eq(memos.userId, userId), isNull(memos.deletedAt)));
    const dup = existingRows.find(
      (r) => normTitle(r.title) === normTitle(title) && String(r.eventStartDate || '').slice(0, 10) === startKey,
    );
    if (dup) return this.getById(userId, dup.id);
    const primaryStock = targets.find((item) => item.targetType === 'STOCK');
    const primarySector = targets.find((item) => item.targetType === 'SECTOR');

    const db = getDb();
    const id = await db.transaction(async (tx) => {
      const result = await tx
        .insert(memos)
        .values({
          uuid: generateUuid(),
          userId,
          stockCode: primaryStock?.targetCode || '',
          stockName: primaryStock?.targetName || '',
          ruleType: this.normalizeRuleType(data.ruleType),
          months: this.normalizeMonths(data.months),
          action: this.normalizeAction(data.action),
          sectorName: primarySector?.targetName || '',
          eventStartDate: dates.startDate,
          eventEndDate: dates.endDate,
          impactDirection: this.normalizeImpactDirection(data.impactDirection),
          impactNote: this.normalizeImpactNote(data.impactNote),
          title,
          content,
          priority: data.priority || 2,
        })
        .$returningId();

      const createdId = result[0]?.id;
      if (!createdId) throw new Error('创建备忘失败');
      await this.replaceTargets(tx, userId, createdId, targets);
      return createdId;
    });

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
    if (data.ruleType !== undefined) updateData.ruleType = this.normalizeRuleType(data.ruleType);
    if (data.months !== undefined) updateData.months = this.normalizeMonths(data.months);
    if (data.action !== undefined) updateData.action = this.normalizeAction(data.action);
    if (data.sectorName !== undefined) updateData.sectorName = String(data.sectorName || '').trim().slice(0, 64);
    if (data.title !== undefined) updateData.title = String(data.title || '').trim();
    if (data.content !== undefined) updateData.content = String(data.content || '').trim() || null;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.impactDirection !== undefined) updateData.impactDirection = this.normalizeImpactDirection(data.impactDirection);
    if (data.impactNote !== undefined) updateData.impactNote = this.normalizeImpactNote(data.impactNote);

    const hasEventDateInput = data.eventStartDate !== undefined || data.eventEndDate !== undefined;
    if (hasEventDateInput) {
      // 只传一端时按「未传端保持原值」合并，避免把另一端的区间清空
      const merged = this.normalizeEventDates(
        data.eventStartDate !== undefined ? data.eventStartDate : existing.eventStartDate,
        data.eventEndDate !== undefined ? data.eventEndDate : existing.eventEndDate,
      );
      updateData.eventStartDate = merged.startDate;
      updateData.eventEndDate = merged.endDate;
    }

    if (data.title !== undefined || data.content !== undefined) {
      const nextTitle = data.title !== undefined ? String(data.title || '').trim() : existing.title || '';
      const nextContent = data.content !== undefined ? String(data.content || '').trim() : existing.content || '';
      if (!nextTitle && !nextContent) throw new Error('备忘标题或内容不能为空');
    }

    // 标的字段显式传入（含旧字段兼容）时才重建，避免「只改标题」把标的清空
    const hasTargetInput = data.targets !== undefined
      || data.stockCode !== undefined
      || data.stockName !== undefined
      || data.sectorName !== undefined;
    const targets = hasTargetInput
      ? this.normalizeTargets(data.targets, data.stockCode, data.stockName, data.sectorName)
      : null;
    if (targets) {
      const primaryStock = targets.find((item) => item.targetType === 'STOCK');
      const primarySector = targets.find((item) => item.targetType === 'SECTOR');
      updateData.stockCode = primaryStock?.targetCode || '';
      updateData.stockName = primaryStock?.targetName || '';
      updateData.sectorName = primarySector?.targetName || '';
    }

    const db = getDb();
    await db.transaction(async (tx) => {
      await tx
        .update(memos)
        .set(updateData)
        .where(and(eq(memos.id, id), eq(memos.userId, userId)));
      if (targets) {
        await this.replaceTargets(tx, userId, id, targets);
      }
    });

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
    if (!row) return null;
    const targetsMap = await this.loadTargets([row.id]);
    return this.toMemo(row, targetsMap.get(row.id) || []);
  }

  /**
   * 复盘相关性筛选：只返回与本次复盘相关的备忘（命中复盘日期 + 持仓股/持仓板块）。
   *
   * 相关性口径：
   *   1) 日期：有事件起止日期 → 复盘日落在区间内（缺结束日=长期有效）；
   *      无日期但设置了适用月份 → 复盘月份命中；都没有 → 视为长期备忘；
   *   2) 标的：无标的 → 全局生效；否则任一股票代码命中，或任一板块命中持仓行业。
   *
   * @param opts.industries 持仓股票所属行业（来自 stock_pool.industry），用于板块级备忘匹配
   */
  async listRelevantForReview(
    userId: number,
    opts: {
      reviewDate?: string;
      stockCodes?: string[];
      industries?: string[];
      limit?: number;
    },
  ): Promise<ReviewMemo[]> {
    const db = getDb();
    const reviewDate = String(opts.reviewDate || '').slice(0, 10) || this.today();
    const reviewMonth = parseInt(reviewDate.slice(5, 7), 10);
    const stockSet = new Set((opts.stockCodes || []).map((code) => String(code || '').trim()).filter(Boolean));
    const industrySet = new Set((opts.industries || []).map((name) => String(name || '').trim()).filter(Boolean));

    const rows = await db
      .select()
      .from(memos)
      .where(and(eq(memos.userId, userId), isNull(memos.deletedAt)))
      .orderBy(asc(memos.priority), desc(memos.updatedAt))
      .limit(200);
    if (!rows.length) return [];

    const targetsMap = await this.loadTargets(rows.map((row) => row.id));
    const filtered = rows.filter((row) => {
      if (!this.isDateRelevant(row, reviewDate, reviewMonth)) return false;
      const targets = targetsMap.get(row.id) || this.legacyTargets(row);
      if (!targets.length) return true;
      return targets.some((target) => {
        if (target.targetType === 'STOCK') return stockSet.has(target.targetCode);
        return industrySet.has(target.targetName) || industrySet.has(target.targetCode);
      });
    });

    // 优先级高在前；同日期的按生效日开始升序（空值在后），其余保持 updatedAt 倒序
    filtered.sort((a, b) => {
      const priorityDiff = Number(a.priority ?? 2) - Number(b.priority ?? 2);
      if (priorityDiff !== 0) return priorityDiff;
      const aStart = a.eventStartDate ? String(a.eventStartDate).slice(0, 10) : '';
      const bStart = b.eventStartDate ? String(b.eventStartDate).slice(0, 10) : '';
      if (aStart && bStart && aStart !== bStart) return aStart.localeCompare(bStart);
      if (aStart && !bStart) return -1;
      if (!aStart && bStart) return 1;
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return bTime - aTime;
    });

    const limit = Math.max(1, Number(opts.limit ?? 20) || 20);
    return filtered.slice(0, limit).map((row) => this.toReviewMemo(row, targetsMap.get(row.id) || this.legacyTargets(row)));
  }

  /** 批量读取标的并按 memoId 分组 */
  private async loadTargets(memoIds: number[]): Promise<Map<number, NormalizedTarget[]>> {
    const map = new Map<number, NormalizedTarget[]>();
    const ids = (memoIds || []).filter((id) => Number.isFinite(Number(id)));
    if (!ids.length) return map;
    const rows = await getDb()
      .select()
      .from(memoTargets)
      .where(inArray(memoTargets.memoId, ids))
      .orderBy(asc(memoTargets.id));
    for (const row of rows) {
      const list = map.get(row.memoId) || [];
      list.push({
        targetType: row.targetType === 'SECTOR' ? 'SECTOR' : 'STOCK',
        targetCode: String(row.targetCode || ''),
        targetName: String(row.targetName || row.targetCode || ''),
      });
      map.set(row.memoId, list);
    }
    return map;
  }

  /** 重建某条备忘的标的（更新/新建共用） */
  private async replaceTargets(
    tx: any,
    userId: number,
    memoId: number,
    targets: NormalizedTarget[],
  ) {
    await tx.delete(memoTargets).where(and(eq(memoTargets.memoId, memoId), eq(memoTargets.userId, userId)));
    if (!targets.length) return;
    await tx.insert(memoTargets).values(targets.map((target) => ({
      uuid: generateUuid(),
      memoId,
      userId,
      targetType: target.targetType,
      targetCode: target.targetCode,
      targetName: target.targetName,
    })));
  }

  /** DB 行 → 接口返回（剥离内部字段；targets 为空时用旧列派生兼容） */
  private toMemo(row: Record<string, any>, targets: NormalizedTarget[]) {
    const normalized = targets.length ? targets : this.legacyTargets(row);
    const primaryStock = normalized.find((item) => item.targetType === 'STOCK');
    const primarySector = normalized.find((item) => item.targetType === 'SECTOR');
    return {
      id: row.id,
      uuid: row.uuid,
      stockCode: row.stockCode || primaryStock?.targetCode || undefined,
      stockName: row.stockName || primaryStock?.targetName || undefined,
      ruleType: row.ruleType || undefined,
      months: row.months || '',
      action: row.action || undefined,
      sectorName: row.sectorName || primarySector?.targetName || undefined,
      eventStartDate: row.eventStartDate ? String(row.eventStartDate).slice(0, 10) : null,
      eventEndDate: row.eventEndDate ? String(row.eventEndDate).slice(0, 10) : null,
      impactDirection: row.impactDirection || '',
      impactNote: row.impactNote || '',
      targets: normalized.map((item) => ({
        targetType: item.targetType,
        targetCode: item.targetCode,
        targetName: item.targetName || undefined,
      })),
      title: row.title || undefined,
      content: row.content || null,
      priority: row.priority ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** DB 行 → 复盘注入用的轻量备忘 */
  private toReviewMemo(row: Record<string, any>, targets: NormalizedTarget[]): ReviewMemo {
    return {
      id: row.id,
      title: row.title || undefined,
      content: row.content || null,
      ruleType: row.ruleType || undefined,
      months: row.months || '',
      action: row.action || undefined,
      priority: row.priority ?? 2,
      impactDirection: row.impactDirection || '',
      impactNote: row.impactNote || '',
      eventStartDate: row.eventStartDate ? String(row.eventStartDate).slice(0, 10) : null,
      eventEndDate: row.eventEndDate ? String(row.eventEndDate).slice(0, 10) : null,
      targets: targets.map((item) => ({
        targetType: item.targetType,
        targetCode: item.targetCode,
        targetName: item.targetName || undefined,
      })),
    };
  }

  /** 旧单标的列 → 统一标的数组（迁移前数据/未重建标的时兜底） */
  private legacyTargets(row: Record<string, any>): NormalizedTarget[] {
    const list: NormalizedTarget[] = [];
    const stockCode = String(row.stockCode || '').trim();
    if (stockCode) {
      list.push({
        targetType: 'STOCK',
        targetCode: stockCode,
        targetName: String(row.stockName || '').trim(),
      });
    }
    const sectorName = String(row.sectorName || '').trim();
    if (sectorName) {
      list.push({ targetType: 'SECTOR', targetCode: sectorName, targetName: sectorName });
    }
    return list;
  }

  /** 规则类型归一化：仅保留白名单值，其余视为未分类 */
  private normalizeRuleType(value?: string): string {
    const v = String(value || '').trim().toUpperCase();
    return MEMO_RULE_TYPES.includes(v) ? v : '';
  }

  /** 动作归一化：仅保留白名单值 */
  private normalizeAction(value?: string): string {
    const v = String(value || '').trim().toUpperCase();
    return MEMO_ACTIONS.includes(v) ? v : '';
  }

  /** 影响方向归一化：仅保留白名单值，其余置空 */
  private normalizeImpactDirection(value?: string): string {
    const v = String(value || '').trim().toUpperCase();
    return MEMO_IMPACT_DIRECTIONS.includes(v) ? v : '';
  }

  /** 影响说明归一化：去空白并限长 */
  private normalizeImpactNote(value?: string): string {
    return String(value || '').trim().slice(0, 255);
  }

  /**
   * 标的归一化：合并显式 targets 与旧单标的字段，去重后最多 20 条。
   * 股票只保留 6 位数字代码；板块名称 trim 后截断 64 字符。
   */
  private normalizeTargets(
    targets?: MemoTargetDto[],
    stockCode?: string,
    stockName?: string,
    sectorName?: string,
  ): NormalizedTarget[] {
    const list: NormalizedTarget[] = [];
    const seen = new Set<string>();
    const push = (target: NormalizedTarget) => {
      const key = `${target.targetType}:${target.targetCode}`;
      if (!target.targetCode || seen.has(key)) return;
      seen.add(key);
      list.push(target);
    };

    for (const raw of Array.isArray(targets) ? targets : []) {
      if (!raw || typeof raw !== 'object') continue;
      const type = String((raw as MemoTargetDto).targetType || '').trim().toUpperCase();
      if (type === 'STOCK') {
        const code = String((raw as MemoTargetDto).targetCode || '').trim();
        if (!/^\d{6}$/.test(code)) continue;
        const name = String((raw as MemoTargetDto).targetName || '').trim().slice(0, 32);
        push({ targetType: 'STOCK', targetCode: code, targetName: name });
      } else if (type === 'SECTOR') {
        const name = String((raw as MemoTargetDto).targetName || (raw as MemoTargetDto).targetCode || '').trim().slice(0, 64);
        if (!name) continue;
        push({ targetType: 'SECTOR', targetCode: name, targetName: name });
      }
    }

    // 旧字段兼容：PlanFormDialog / 首页卡片等仍按单股票传参
    const legacyCode = String(stockCode || '').trim();
    if (/^\d{6}$/.test(legacyCode)) {
      push({
        targetType: 'STOCK',
        targetCode: legacyCode,
        targetName: String(stockName || '').trim().slice(0, 32),
      });
    }
    const legacySector = String(sectorName || '').trim().slice(0, 64);
    if (legacySector) {
      push({ targetType: 'SECTOR', targetCode: legacySector, targetName: legacySector });
    }

    return list.slice(0, 20);
  }

  /** 事件日期归一化：接受 YYYY-MM-DD / Date / 空；结束日不得早于开始日 */
  private normalizeEventDates(
    startValue?: string | Date | null,
    endValue?: string | Date | null,
  ): { startDate: string | null; endDate: string | null } {
    const startDate = this.normalizeDate(startValue);
    const endDate = this.normalizeDate(endValue);
    if (startDate && endDate && endDate < startDate) {
      throw new Error('事件结束日期不能早于开始日期');
    }
    return { startDate, endDate };
  }

  /** 单个日期归一化：空返回 null，非法格式直接报错（避免脏值进入区间匹配） */
  private normalizeDate(value?: string | Date | null): string | null {
    if (!value) return null;
    const text = value instanceof Date
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : String(value).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error('事件日期格式无效（应为 YYYY-MM-DD）');
    return text;
  }

  /** 日期相关性：日期区间优先，其次适用月份，都没有视为长期有效 */
  private isDateRelevant(row: Record<string, any>, reviewDate: string, reviewMonth: number): boolean {
    const start = row.eventStartDate ? String(row.eventStartDate).slice(0, 10) : '';
    const end = row.eventEndDate ? String(row.eventEndDate).slice(0, 10) : '';
    if (start || end) {
      if (start && reviewDate < start) return false;
      if (end && reviewDate > end) return false;
      return true;
    }
    const months = this.parseMonths(row.months);
    if (months.length) return months.includes(reviewMonth);
    return true;
  }

  private parseMonths(value?: string): number[] {
    return String(value || '')
      .split(',')
      .map((item) => parseInt(item.trim(), 10))
      .filter((month) => month >= 1 && month <= 12);
  }

  private today(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  /** 月份归一化：过滤非法值、去重、升序，输出逗号分隔字符串 */
  private normalizeMonths(value?: string): string {
    const months = String(value || '')
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => n >= 1 && n <= 12);
    return Array.from(new Set(months)).sort((a, b) => a - b).join(',');
  }
}

export const memosService = new MemoService();
