import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { strategies, tradingRounds } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { STRATEGY_PREFIX, BUILTIN_STRATEGY_KEYS } from '../constants/assessmentStrategies.js';
import { BUILTIN_STRATEGY_REGISTRY, type StrategyField, type StrategyFieldType } from '../constants/strategyContract.js';

/** 单条战法（indicators/契约字段已解析） */
export interface StrategyRow {
  id: number;
  strategyKey: string;
  strategyName: string;
  description: string | null;
  indicators: string[];
  /** 输入字段契约 */
  inputFields: StrategyField[];
  /** 输出字段契约 */
  outputFields: StrategyField[];
  /** 契约备注大文本 */
  contractNote: string | null;
  enabled: boolean;
  sort: number;
  createdAt: Date;
  updatedAt: Date;
}

/** 单个战法的绩效统计 */
export interface StrategyPerformance {
  strategyId: number;
  strategyKey: string;
  strategyName: string;
  enabled: boolean;
  /** 归因轮次总数（含进行中） */
  roundCount: number;
  /** 已平仓轮次数 */
  closedRoundCount: number;
  /** 总利润金额（盈利轮次 total_profit 之和，正数） */
  totalProfitAmount: number;
  /** 总亏损金额（亏损轮次 total_profit 之和，负数） */
  totalLossAmount: number;
  /** 胜率（盈利轮次 / 已平仓轮次 * 100） */
  winRate: number;
  /** 盈亏比（平均盈利 / |平均亏损|，无亏损轮次时为 null） */
  profitLossRatio: number | null;
}

/**
 * 战法管理服务 — CRUD + 启停 + 绩效聚合 + 轮次归因
 * strategies 表为 AI 战法维度唯一事实来源
 */
export class StrategyService {

  /** 查询战法列表（userId 隔离 + 软删过滤），sort/id 升序 */
  async list(userId: number, params?: { enabled?: boolean }): Promise<StrategyRow[]> {
    const db = getDb();
    const conditions = [eq(strategies.userId, userId), isNull(strategies.deletedAt)];
    if (params?.enabled != null) conditions.push(eq(strategies.enabled, params.enabled));

    const rows = await db
      .select()
      .from(strategies)
      .where(and(...conditions))
      .orderBy(asc(strategies.sort), asc(strategies.id));

    return rows.map(r => this.formatRow(r));
  }

  /** 查询启用战法（供 AI 动态化 / 前端维度联动使用） */
  async listEnabled(userId: number): Promise<StrategyRow[]> {
    return this.list(userId, { enabled: true });
  }

  /** 新增战法：自建 strategy_key 自动加 strategy_ 前缀（复用战法识别协议） */
  async create(userId: number, data: { strategyName: string; description?: string; indicators?: string[]; inputFields?: StrategyField[]; outputFields?: StrategyField[]; contractNote?: string; sort?: number }) {
    const db = getDb();
    const name = String(data.strategyName || '').trim();
    if (!name) throw new Error('战法名称不能为空');

    const inputFields = this.validateFields(data.inputFields);
    const outputFields = this.validateFields(data.outputFields);

    // strategy_key 由名称生成：非中文 ASCII 部分转小写，中文用 pinyin 不可行则回退时间戳，保证唯一可读
    const baseKey = name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 20) || `s${Date.now()}`;
    const strategyKey = `${STRATEGY_PREFIX}${baseKey}`;

    // 唯一键冲突时追加时间戳（同用户同 key 软删记录已占用唯一键的场景）
    let finalKey = strategyKey;
    const [dup] = await db
      .select({ id: strategies.id })
      .from(strategies)
      .where(and(eq(strategies.userId, userId), eq(strategies.strategyKey, strategyKey)))
      .limit(1);
    if (dup) finalKey = `${strategyKey}_${Date.now()}`;

    const result = await db
      .insert(strategies)
      .values({
        uuid: generateUuid(),
        userId,
        strategyKey: finalKey,
        strategyName: name,
        description: data.description || null,
        indicators: data.indicators?.length ? JSON.stringify(data.indicators) : null,
        inputFields: inputFields.length ? JSON.stringify(inputFields) : null,
        outputFields: outputFields.length ? JSON.stringify(outputFields) : null,
        contractNote: data.contractNote?.trim() || null,
        enabled: true,
        sort: data.sort ?? 0,
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`战法已创建: id=${id}, userId=${userId}, key=${finalKey}, name=${name}`);
    return this.getById(userId, id);
  }

  /** 编辑战法：内置战法（pullbackLine/ma3ma8）key 与契约不可改；名称/描述/关键指标可改 */
  async update(userId: number, id: number, data: { strategyName?: string; description?: string; indicators?: string[]; inputFields?: StrategyField[]; outputFields?: StrategyField[]; contractNote?: string; sort?: number }) {
    const db = getDb();
    const existing = await this.getRawById(userId, id);
    if (!existing) throw new Error('战法不存在');

    const isBuiltin = (BUILTIN_STRATEGY_KEYS as readonly string[]).includes(existing.strategyKey);

    // 内置战法契约保护：输入/输出字段必须与内置注册表一致（前端契约区已禁用，此处兜底拦截）
    // getRawById 返回 raw 行（契约列为 JSON 字符串），先 parseFields 再比较
    if (isBuiltin && data.inputFields != null && !this.fieldsEqual(data.inputFields, this.parseFields((existing as any).inputFields))) {
      throw new Error(`内置战法「${existing.strategyName}」的输入字段契约受保护，不可修改`);
    }
    if (isBuiltin && data.outputFields != null && !this.fieldsEqual(data.outputFields, this.parseFields((existing as any).outputFields))) {
      throw new Error(`内置战法「${existing.strategyName}」的输出字段契约受保护，不可修改`);
    }

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.strategyName != null) {
      const name = String(data.strategyName).trim();
      if (!name) throw new Error('战法名称不能为空');
      updateData.strategyName = name;
    }
    if (data.description !== undefined) updateData.description = data.description || null;
    if (data.indicators !== undefined) {
      updateData.indicators = data.indicators?.length ? JSON.stringify(data.indicators) : null;
    }
    if (data.inputFields !== undefined) {
      const fields = this.validateFields(data.inputFields);
      updateData.inputFields = fields.length ? JSON.stringify(fields) : null;
    }
    if (data.outputFields !== undefined) {
      const fields = this.validateFields(data.outputFields);
      updateData.outputFields = fields.length ? JSON.stringify(fields) : null;
    }
    if (data.contractNote !== undefined) updateData.contractNote = data.contractNote?.trim() || null;
    if (data.sort != null) updateData.sort = data.sort;

    await db
      .update(strategies)
      .set(updateData)
      .where(and(eq(strategies.id, id), eq(strategies.userId, userId), isNull(strategies.deletedAt)));

    return this.getById(userId, id);
  }

  /** 删除战法（软删）：内置战法拒绝删除；同时将关联轮次 strategy_id 置 NULL（保留轮次与盈亏数据） */
  async remove(userId: number, id: number) {
    const db = getDb();
    const existing = await this.getRawById(userId, id);
    if (!existing) throw new Error('战法不存在');
    if ((BUILTIN_STRATEGY_KEYS as readonly string[]).includes(existing.strategyKey)) {
      throw new Error(`内置战法「${existing.strategyName}」不可删除，如需下线请停用`);
    }

    await db
      .update(strategies)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(strategies.id, id), eq(strategies.userId, userId), isNull(strategies.deletedAt)));

    // 归因轮次解除关联（不破坏轮次数据）
    await db
      .update(tradingRounds)
      .set({ strategyId: null, updatedAt: new Date() })
      .where(and(eq(tradingRounds.strategyId, id), eq(tradingRounds.userId, userId)));

    logger.info(`战法已删除: id=${id}, userId=${userId}, key=${existing.strategyKey}`);
    return { id, deletedAt: new Date().toISOString() };
  }

  /** 启用/停用战法（内置战法同样可启停：38战法停用 = AI 维度整体下线） */
  async toggleStatus(userId: number, id: number, enabled: boolean) {
    const db = getDb();
    const existing = await this.getRawById(userId, id);
    if (!existing) throw new Error('战法不存在');

    await db
      .update(strategies)
      .set({ enabled, updatedAt: new Date() })
      .where(and(eq(strategies.id, id), eq(strategies.userId, userId), isNull(strategies.deletedAt)));

    logger.info(`战法已${enabled ? '启用' : '停用'}: id=${id}, userId=${userId}, key=${existing.strategyKey}`);
    return this.getById(userId, id);
  }

  /**
   * 绩效统计（实时聚合 trading_rounds，无冗余表）
   * 数据源：归因到该战法的轮次（status=CLOSED 才计入盈亏/胜率/盈亏比）
   */
  async getPerformance(userId: number, strategyId?: number): Promise<StrategyPerformance[]> {
    const db = getDb();

    // 1) 取参战法清单（含停用，便于前端展示停用战法的历史绩效）
    const strategyConditions = [eq(strategies.userId, userId), isNull(strategies.deletedAt)];
    if (strategyId != null) strategyConditions.push(eq(strategies.id, strategyId));
    const strategyRows = await db
      .select()
      .from(strategies)
      .where(and(...strategyConditions))
      .orderBy(asc(strategies.sort), asc(strategies.id));

    if (strategyRows.length === 0) return [];

    // 2) 一次聚合查询：按 strategy_id 分组统计轮次
    const aggRows = await db
      .select({
        strategyId: tradingRounds.strategyId,
        roundCount: sql<number>`COUNT(*)`,
        closedRoundCount: sql<number>`SUM(CASE WHEN ${tradingRounds.status} = 'CLOSED' THEN 1 ELSE 0 END)`,
        totalProfitAmount: sql<string | null>`SUM(CASE WHEN ${tradingRounds.status} = 'CLOSED' AND ${tradingRounds.totalProfit} > 0 THEN ${tradingRounds.totalProfit} ELSE 0 END)`,
        totalLossAmount: sql<string | null>`SUM(CASE WHEN ${tradingRounds.status} = 'CLOSED' AND ${tradingRounds.totalProfit} < 0 THEN ${tradingRounds.totalProfit} ELSE 0 END)`,
        winCount: sql<number>`SUM(CASE WHEN ${tradingRounds.status} = 'CLOSED' AND ${tradingRounds.totalProfit} > 0 THEN 1 ELSE 0 END)`,
        avgProfit: sql<string | null>`AVG(CASE WHEN ${tradingRounds.status} = 'CLOSED' AND ${tradingRounds.totalProfit} > 0 THEN ${tradingRounds.totalProfit} ELSE NULL END)`,
        avgLoss: sql<string | null>`AVG(CASE WHEN ${tradingRounds.status} = 'CLOSED' AND ${tradingRounds.totalProfit} < 0 THEN ${tradingRounds.totalProfit} ELSE NULL END)`,
      })
      .from(tradingRounds)
      .where(and(
        eq(tradingRounds.userId, userId),
        isNull(tradingRounds.deletedAt),
        sql`${tradingRounds.strategyId} IS NOT NULL`,
      ))
      .groupBy(tradingRounds.strategyId);

    const aggMap = new Map(aggRows.map(r => [r.strategyId as number, r]));

    return strategyRows.map(s => {
      const agg = aggMap.get(s.id);
      const closedRoundCount = Number(agg?.closedRoundCount || 0);
      const winCount = Number(agg?.winCount || 0);
      const totalProfitAmount = Math.round(Number(agg?.totalProfitAmount || 0) * 100) / 100;
      const totalLossAmount = Math.round(Number(agg?.totalLossAmount || 0) * 100) / 100;
      const avgProfit = agg?.avgProfit != null ? Number(agg.avgProfit) : null;
      const avgLoss = agg?.avgLoss != null ? Number(agg.avgLoss) : null;
      return {
        strategyId: s.id,
        strategyKey: s.strategyKey,
        strategyName: s.strategyName,
        enabled: !!s.enabled,
        roundCount: Number(agg?.roundCount || 0),
        closedRoundCount,
        totalProfitAmount,
        totalLossAmount,
        winRate: closedRoundCount > 0 ? Math.round((winCount / closedRoundCount) * 10000) / 100 : 0,
        profitLossRatio: avgProfit != null && avgLoss != null && avgLoss !== 0
          ? Math.round((avgProfit / Math.abs(avgLoss)) * 100) / 100
          : null,
      };
    });
  }

  /** 轮次归因：设置/清空轮次关联战法 */
  async assignRoundStrategy(userId: number, roundId: number, strategyId: number | null) {
    const db = getDb();

    const [round] = await db
      .select({ id: tradingRounds.id })
      .from(tradingRounds)
      .where(and(eq(tradingRounds.id, roundId), eq(tradingRounds.userId, userId), isNull(tradingRounds.deletedAt)))
      .limit(1);
    if (!round) throw new Error('交易轮次不存在');

    if (strategyId != null) {
      const [strategy] = await db
        .select({ id: strategies.id })
        .from(strategies)
        .where(and(eq(strategies.id, strategyId), eq(strategies.userId, userId), isNull(strategies.deletedAt)))
        .limit(1);
      if (!strategy) throw new Error('战法不存在');
    }

    await db
      .update(tradingRounds)
      .set({ strategyId, updatedAt: new Date() })
      .where(and(eq(tradingRounds.id, roundId), eq(tradingRounds.userId, userId)));

    logger.info(`轮次归因战法已更新: roundId=${roundId}, userId=${userId}, strategyId=${strategyId}`);
    return { id: roundId, strategyId };
  }

  // ---------- 内部方法 ----------

  /** 按 ID 查询（已格式化） */
  private async getById(userId: number, id: number): Promise<StrategyRow> {
    const raw = await this.getRawById(userId, id);
    if (!raw) throw new Error('战法不存在');
    return this.formatRow(raw);
  }

  /** 按 ID 查询原始记录 */
  private async getRawById(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(strategies)
      .where(and(eq(strategies.id, id), eq(strategies.userId, userId), isNull(strategies.deletedAt)))
      .limit(1);
    return row || null;
  }

  /** 格式化：indicators/契约字段 JSON 字符串 → 对象 */
  private formatRow(r: typeof strategies.$inferSelect): StrategyRow {
    let indicators: string[] = [];
    if (r.indicators) {
      try {
        const parsed = JSON.parse(r.indicators);
        if (Array.isArray(parsed)) indicators = parsed.map(String);
      } catch {
        indicators = [];
      }
    }
    return {
      id: r.id,
      strategyKey: r.strategyKey,
      strategyName: r.strategyName,
      description: r.description || null,
      indicators,
      inputFields: this.parseFields((r as any).inputFields),
      outputFields: this.parseFields((r as any).outputFields),
      contractNote: (r as any).contractNote || null,
      enabled: !!r.enabled,
      sort: r.sort ?? 0,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** 解析契约字段 JSON（失败回退空数组） */
  private parseFields(raw: unknown): StrategyField[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(String(raw));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((it: any) => it && typeof it.name === 'string' && it.name.trim())
        .map((it: any) => ({
          name: String(it.name).trim(),
          label: String(it.label || it.name).trim(),
          type: (['number', 'string', 'bool'].includes(it.type) ? it.type : 'string') as StrategyFieldType,
          desc: it.desc ? String(it.desc) : undefined,
        }));
    } catch {
      return [];
    }
  }

  /** 契约字段校验：name 非空（≤32）、type 枚举；空数组返回 [] */
  private validateFields(fields?: StrategyField[]): StrategyField[] {
    if (!fields || !fields.length) return [];
    return fields.map((f, idx) => {
      const name = String(f?.name || '').trim();
      if (!name) throw new Error(`第 ${idx + 1} 个契约字段缺少字段名`);
      if (name.length > 32) throw new Error(`契约字段名 ${name} 超过 32 字符`);
      const type: StrategyFieldType = (['number', 'string', 'bool'] as const).includes(f?.type as any)
        ? f.type
        : 'string';
      return {
        name,
        label: String(f?.label || name).trim(),
        type,
        desc: f?.desc ? String(f.desc) : undefined,
      };
    });
  }

  /** 契约字段一致性比较（用于内置战法契约保护，忽略顺序） */
  private fieldsEqual(a: StrategyField[], b: StrategyField[]): boolean {
    if (a.length !== b.length) return false;
    const keyOf = (f: StrategyField) => `${f.name}|${f.label}|${f.type}|${f.desc || ''}`;
    const setA = new Set(a.map(keyOf));
    const setB = new Set(b.map(keyOf));
    if (setA.size !== setB.size) return false;
    for (const k of setA) if (!setB.has(k)) return false;
    return true;
  }
}

export const strategyService = new StrategyService();
