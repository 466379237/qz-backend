import { and, desc, eq, isNull, like, or } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { dataSources } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { SOURCE_CATALOG, isKnownSourceKey } from '../modules/data-fetch/adapters/index.js';
import { quoteSinaAdapter } from '../modules/data-fetch/adapters/quoteSina.adapter.js';
import { quoteEastmoneyAdapter } from '../modules/data-fetch/adapters/quoteEastmoney.adapter.js';
import { klineTencentIfzqAdapter, klineTencentProxyAdapter } from '../modules/data-fetch/adapters/klineTencent.adapter.js';
import { klineSinaAdapter } from '../modules/data-fetch/adapters/klineSina.adapter.js';
import { sectorMxAdapter } from '../modules/data-fetch/adapters/sectorMx.adapter.js';
import { sectorEastmoneyDelayAdapter } from '../modules/data-fetch/adapters/sectorEastmoney.adapter.js';
import { overseasIndexSinaAdapter } from '../modules/data-fetch/adapters/overseasIndexSina.adapter.js';

/**
 * 数据源管理服务
 *
 * 职责边界（与计划一致）：
 *   - 页面：源是否存在、是否启用、源级超时/重试；
 *   - 工作流：只决定「先调哪个源、失败后调哪个源」；
 *   - 新协议：必须先在 adapters/SOURCE_CATALOG 里实现并登记，页面只能从目录里选。
 */

/** 缓存 30s，写操作主动失效（单实例口径；多副本下最坏 30s 延迟） */
const CACHE_TTL_MS = 30_000;

export interface DataSourceRow {
  id: number;
  uuid: string;
  sourceKey: string;
  sourceName: string;
  category: 'QUOTE' | 'KLINE' | 'SECTOR';
  level: string;
  host: string | null;
  timeoutMs: number;
  retryCount: number;
  enabled: boolean;
  description: string | null;
  updatedAt: Date | null;
}

interface CacheEntry {
  value: DataSourceRow | null;
  expiresAt: number;
}

const keyCache = new Map<string, CacheEntry>();

function invalidateCache(sourceKey?: string): void {
  if (sourceKey) keyCache.delete(sourceKey);
  else keyCache.clear();
}

/** 归一 DB 行（boolean 在 mysql2 下可能是 0/1，统一转 boolean） */
function normalizeRow(row: any): DataSourceRow {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    sourceKey: String(row.sourceKey),
    sourceName: String(row.sourceName),
    category: row.category,
    level: String(row.level ?? 'L2'),
    host: row.host ?? null,
    timeoutMs: Number(row.timeoutMs ?? 8000),
    retryCount: Number(row.retryCount ?? 0),
    enabled: Boolean(Number(row.enabled)),
    description: row.description ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

export class DataSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataSourceError';
  }
}

export const dataSourceService = {
  /** 列表（分类 / 状态 / 关键字） */
  async list(query: { category?: string; enabled?: string; keyword?: string } = {}) {
    const db = getDb();
    const conditions: any[] = [isNull(dataSources.deletedAt)];
    if (query.category && ['QUOTE', 'KLINE', 'SECTOR'].includes(query.category)) {
      conditions.push(eq(dataSources.category, query.category as any));
    }
    if (query.enabled === 'true' || query.enabled === 'false') {
      conditions.push(eq(dataSources.enabled, query.enabled === 'true'));
    }
    const keyword = String(query.keyword ?? '').trim();
    if (keyword) {
      conditions.push(or(
        like(dataSources.sourceKey, `%${keyword}%`),
        like(dataSources.sourceName, `%${keyword}%`),
        like(dataSources.host, `%${keyword}%`),
      ));
    }
    const rows = await db
      .select()
      .from(dataSources)
      .where(and(...conditions))
      .orderBy(dataSources.category, desc(dataSources.level), dataSources.sourceKey);
    return rows.map(normalizeRow);
  },

  /** 可用 adapter 目录（标注是否已注册，供新增下拉） */
  async catalog() {
    const existing = await db_select_keys();
    return SOURCE_CATALOG.map((item) => ({
      ...item,
      registered: existing.has(item.sourceKey),
    }));
  },

  /**
   * 按 source_key 取源（带 30s 缓存）
   * 供 tool handler 读取 enabled / timeout / retry；查不到返回 null。
   */
  async getByKey(sourceKey: string): Promise<DataSourceRow | null> {
    const key = String(sourceKey ?? '').trim();
    if (!key) return null;
    const cached = keyCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const db = getDb();
    const [row] = await db
      .select()
      .from(dataSources)
      .where(and(eq(dataSources.sourceKey, key), isNull(dataSources.deletedAt)))
      .limit(1);
    const value = row ? normalizeRow(row) : null;
    keyCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  },

  /**
   * 校验源是否可用（fail-closed）
   * 停用 / 不存在 / 已删除都返回 ok:false，由工作流 branch 自动降级，不抛错。
   */
  async assertUsable(sourceKey: string): Promise<{ ok: boolean; reason?: 'SOURCE_DISABLED' | 'SOURCE_NOT_FOUND'; row: DataSourceRow | null }> {
    const row = await this.getByKey(sourceKey);
    if (!row) return { ok: false, reason: 'SOURCE_NOT_FOUND', row: null };
    if (!row.enabled) return { ok: false, reason: 'SOURCE_DISABLED', row };
    return { ok: true, row };
  },

  /** 从目录注册新源（只能选已实现的 adapter） */
  async create(body: Record<string, any>) {
    const sourceKey = String(body?.sourceKey ?? '').trim();
    if (!sourceKey) throw new DataSourceError('sourceKey 不能为空');
    if (!isKnownSourceKey(sourceKey)) {
      throw new DataSourceError(`adapters 目录中不存在该源: ${sourceKey}（新增协议需先开发 adapter）`);
    }
    const meta = SOURCE_CATALOG.find((item) => item.sourceKey === sourceKey)!;
    const db = getDb();
    const existed = await db
      .select({ id: dataSources.id, deletedAt: dataSources.deletedAt })
      .from(dataSources)
      .where(eq(dataSources.sourceKey, sourceKey))
      .limit(1);
    if (existed.length && !existed[0].deletedAt) {
      throw new DataSourceError(`该源已注册: ${sourceKey}`);
    }

    const payload = {
      uuid: generateUuid(),
      sourceKey,
      sourceName: String(body?.sourceName ?? meta.sourceName).trim() || meta.sourceName,
      category: (body?.category && ['QUOTE', 'KLINE', 'SECTOR'].includes(String(body.category))
        ? String(body.category)
        : meta.category) as any,
      level: String(body?.level ?? meta.level).trim() || meta.level,
      host: String(body?.host ?? meta.host).trim() || meta.host,
      timeoutMs: Number(body?.timeoutMs ?? 8000) || 8000,
      retryCount: Number(body?.retryCount ?? 0) || 0,
      enabled: body?.enabled === undefined ? true : Boolean(body.enabled),
      description: String(body?.description ?? meta.description).trim() || meta.description,
    };

    // 软删除过的同 key 记录直接复用，避免撞唯一键（uuid 保持不变）
    if (existed.length && existed[0].deletedAt) {
      const rest: Record<string, any> = { ...payload };
      delete rest.uuid;
      await db.update(dataSources).set({ ...rest, deletedAt: null, updatedAt: new Date() } as any)
        .where(eq(dataSources.id, Number(existed[0].id)));
    } else {
      await db.insert(dataSources).values(payload as any);
    }
    invalidateCache(sourceKey);
    logger.info(`[data-source] 注册数据源 ${sourceKey}`);
    return this.getByKey(sourceKey);
  },

  /** 编辑源级参数（不含顺序；source_key 不可改） */
  async update(id: number, body: Record<string, any>) {
    const db = getDb();
    const [row] = await db.select().from(dataSources).where(and(eq(dataSources.id, id), isNull(dataSources.deletedAt))).limit(1);
    if (!row) throw new DataSourceError('数据源不存在');

    const payload: Record<string, any> = { updatedAt: new Date() };
    if (body?.sourceName !== undefined) payload.sourceName = String(body.sourceName).trim();
    if (body?.category !== undefined && ['QUOTE', 'KLINE', 'SECTOR'].includes(String(body.category))) {
      payload.category = String(body.category);
    }
    if (body?.level !== undefined) payload.level = String(body.level).trim();
    if (body?.host !== undefined) payload.host = String(body.host).trim();
    if (body?.timeoutMs !== undefined) payload.timeoutMs = Math.max(100, Number(body.timeoutMs) || 8000);
    if (body?.retryCount !== undefined) payload.retryCount = Math.max(0, Number(body.retryCount) || 0);
    if (body?.description !== undefined) payload.description = String(body.description).trim();

    await db.update(dataSources).set(payload).where(eq(dataSources.id, id));
    invalidateCache(String(row.sourceKey));
    return this.getByKey(String(row.sourceKey));
  },

  /** 启用 / 停用（写后立即失效缓存） */
  async toggle(id: number) {
    const db = getDb();
    const [row] = await db.select().from(dataSources).where(and(eq(dataSources.id, id), isNull(dataSources.deletedAt))).limit(1);
    if (!row) throw new DataSourceError('数据源不存在');
    const next = !Boolean(Number(row.enabled));
    await db.update(dataSources).set({ enabled: next, updatedAt: new Date() } as any).where(eq(dataSources.id, id));
    invalidateCache(String(row.sourceKey));
    logger.info(`[data-source] ${next ? '启用' : '停用'}数据源 ${row.sourceKey}`);
    return { enabled: next };
  },

  /** 软删除（fail-closed：工作流节点调用会返回 SOURCE_DISABLED 并降级） */
  async softDelete(id: number) {
    const db = getDb();
    const [row] = await db.select().from(dataSources).where(and(eq(dataSources.id, id), isNull(dataSources.deletedAt))).limit(1);
    if (!row) throw new DataSourceError('数据源不存在');
    await db.update(dataSources).set({ deletedAt: new Date(), updatedAt: new Date() } as any).where(eq(dataSources.id, id));
    invalidateCache(String(row.sourceKey));
    logger.info(`[data-source] 软删除数据源 ${row.sourceKey}`);
  },

  /**
   * 连通性测试
   * 安全约束：只调用 adapter 里**硬编码**的地址，不使用页面可编辑的 host 字段（防 SSRF）。
   */
  async test(id: number) {
    const db = getDb();
    const [row] = await db.select().from(dataSources).where(and(eq(dataSources.id, id), isNull(dataSources.deletedAt))).limit(1);
    if (!row) throw new DataSourceError('数据源不存在');
    const sourceKey = String(row.sourceKey);
    const opts = { timeoutMs: Number(row.timeoutMs ?? 8000), retry: 0 };

    const startedAt = Date.now();
    try {
      let result: { ok: boolean; error?: string; source: string };
      switch (sourceKey) {
        case 'sina-hq':
          result = await quoteSinaAdapter.fetchOne('600519', opts);
          break;
        case 'eastmoney-push2':
          result = await quoteEastmoneyAdapter.fetchOne('600519', opts);
          break;
        case 'tencent-ifzq':
          result = await klineTencentIfzqAdapter.fetchRows('600519', 5, 'qfq', opts);
          break;
        case 'tencent-qq-proxy':
          result = await klineTencentProxyAdapter.fetchRows('600519', 5, 'qfq', opts);
          break;
        case 'sina-kline':
          result = await klineSinaAdapter.fetchRows('600519', 5, 'qfq', opts);
          break;
        case 'eastmoney-push2delay':
          result = await sectorEastmoneyDelayAdapter.fetchBars('BK0475', opts);
          break;
        case 'mx-data':
          result = await sectorMxAdapter.fetchCloses({ name: '银行', boardCode: 'BK0475' }, opts);
          break;
        case 'sina-global':
          result = await overseasIndexSinaAdapter.fetchQuotes(['100.KS11'], opts);
          break;
        default:
          throw new DataSourceError(`该源暂不支持连通性测试: ${sourceKey}`);
      }
      return {
        ok: Boolean(result.ok),
        source: sourceKey,
        costMs: Date.now() - startedAt,
        error: result.ok ? null : (result.error ?? '未知错误'),
      };
    } catch (error: any) {
      return {
        ok: false,
        source: sourceKey,
        costMs: Date.now() - startedAt,
        error: error instanceof DataSourceError ? error.message : (error?.message || String(error)),
      };
    }
  },
};

/** 取已注册的 source_key 集合（目录标注用） */
async function db_select_keys(): Promise<Set<string>> {
  const db = getDb();
  const rows = await db.select({ sourceKey: dataSources.sourceKey }).from(dataSources).where(isNull(dataSources.deletedAt));
  return new Set(rows.map((row) => String(row.sourceKey)));
}
