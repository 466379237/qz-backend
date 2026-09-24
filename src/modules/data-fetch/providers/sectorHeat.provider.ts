import { and, eq, gt, gte, lte, or, sql } from 'drizzle-orm';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { sectorHeatScores } from '../../../db/schema.js';
import { sysConfigService } from '../../../services/sysConfig.service.js';
import { logger } from '../../../utils/logger.js';

/** 有效期配置缺失/非法时的兜底天数 */
const VALID_DAYS_FALLBACK = 9;
/** 有效期配置 sys_configs key */
const VALID_DAYS_CONFIG_KEY = 'sector_heat_valid_days';
/** 每日记录涨幅前 N + 跌幅前 N */
const TOP_N = 10;

/** 热度归一化：每 N 个百分点（累计涨跌幅）记 1 分 */
export const HEAT_PCT_PER_POINT = 5;
/** 热度归一化分数封顶（与38评分总分同量纲 ±7，综合分=热度分+38总分等权） */
export const HEAT_SCORE_MAX = 7;

/**
 * 原始热度（累计涨跌幅%）→ 归一化热度分（±7，1位小数）。
 * 为什么：38评分总分范围 -7~+7，而热度累计涨跌幅可达 ±几十，直接相加综合分被热度单边主导；
 * 归一化到同量纲后综合分两者等权。线性保序，仅 ±(7×5)%=±35% 以上极端值被截平。
 */
export function normalizeHeatScore(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const score = Math.max(-HEAT_SCORE_MAX, Math.min(HEAT_SCORE_MAX, raw / HEAT_PCT_PER_POINT));
  return Math.round(score * 10) / 10;
}

/** 当日打分条目（分值=当日涨跌幅百分比，涨正跌负） */
export interface SectorDailyScoreItem {
  name: string;
  code: string | null;
  changePct: number;
}

/** 板块热度聚合结果 */
export interface SectorHeatEntry {
  /** 归一化热度分（±7，每5个百分点记1分），原始累计涨跌幅经 normalizeHeatScore 压缩 */
  score: number;
  code: string | null;
  /** 有效期窗口内最近一次打分日（MAX(trade_date)），用于前端展示热度对应日期 */
  lastTradeDate: string | null;
}

/** 取涨幅前 N + 跌幅后 N（完整降序列表；列表不足 2N 时去重合并） */
export function pickHeatItems(full: SectorDailyScoreItem[]): SectorDailyScoreItem[] {
  const sorted = [...full].sort((a, b) => b.changePct - a.changePct);
  if (sorted.length <= TOP_N * 2) return sorted;
  const head = sorted.slice(0, TOP_N);
  const tail = sorted.slice(-TOP_N);
  const seen = new Set(head.map((x) => x.name));
  return [...head, ...tail.filter((x) => !seen.has(x.name))];
}

/**
 * 板块热度积分服务 — 全市场公共数据（不按 userId 隔离）
 * 核心功能用途②：为「购置板块 / 购买参考」提供热度依据——把当日热点榜涨幅前10/跌幅前10板块
 * 按当日涨跌幅打分并滚动累计，形成板块热度假用；同时供今日盯盘 AI 分析的「板块热度条」与用户概念板块库参照。
 * 每交易日记录涨幅前10/跌幅前10板块当日涨跌幅；
 * 热度总分 = 有效期窗口（sector_heat_valid_days，默认9天）内分值之和，可为负；
 * 对外出口（getHeatMap/getDailyScores）一律经 normalizeHeatScore 归一化为 ±7 热度分
 * （每5个百分点记1分、±7封顶），与38评分同量纲、综合分等权；落库口径保持原始涨跌幅不变
 */
export class SectorHeatService {
  /** 读取有效期天数（非法/缺失回退 9） */
  async getValidDays(): Promise<number> {
    try {
      const cfg = await sysConfigService.getByKey(VALID_DAYS_CONFIG_KEY);
      const n = parseInt(String(cfg?.configValue ?? ''), 10);
      return Number.isInteger(n) && n > 0 && n <= 365 ? n : VALID_DAYS_FALLBACK;
    } catch (e: any) {
      logger.warn(`读取 ${VALID_DAYS_CONFIG_KEY} 配置失败，回退 ${VALID_DAYS_FALLBACK}: ${e?.message || e}`);
      return VALID_DAYS_FALLBACK;
    }
  }

  /**
   * 记录当日板块分值（upsert：同日重复刷新覆盖为最新涨跌幅，保证每交易日每板块一条）
   * @param tradeDate YYYY-MM-DD
   */
  async recordDailyScores(items: SectorDailyScoreItem[], tradeDate: string): Promise<number> {
    if (!items.length) return 0;
    const db = getDb();
    let written = 0;
    for (const item of items) {
      const name = String(item.name || '').trim();
      if (!name || !Number.isFinite(item.changePct)) continue;
      // decimal 列需传字符串（项目既有约定）
      const pct = item.changePct.toFixed(4);
      await db
        .insert(sectorHeatScores)
        .values({
          uuid: generateUuid(),
          tradeDate,
          sectorName: name,
          sectorCode: item.code ?? null,
          changePct: pct,
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            changePct: pct,
            sectorCode: item.code ?? null,
            updatedAt: new Date(),
          } as any,
        });
      written += 1;
    }
    logger.info(`[sectorHeat] ${tradeDate} 记录板块分值 ${written} 条`);
    return written;
  }

  /**
   * 有效期窗口内板块热度聚合：SUM(change_pct) GROUP BY sector_name，再归一化为 ±7 热度分
   * @param validDays 缺省读配置（兜底9）
   * @returns Map<板块名, {score(归一化±7), code}>
   */
  async getHeatMap(validDays?: number): Promise<Map<string, SectorHeatEntry>> {
    const days = validDays ?? (await this.getValidDays());
    const db = getDb();
    // 窗口：trade_date > 今天 - days 天（第 days 天当天仍有效、次日起失效）
    const cutoff = sql`DATE_SUB(CURDATE(), INTERVAL ${days} DAY)`;
    const rows = await db
      .select({
        sectorName: sectorHeatScores.sectorName,
        sectorCode: sql<string | null>`MAX(${sectorHeatScores.sectorCode})`,
        score: sql<string>`SUM(${sectorHeatScores.changePct})`,
        lastTradeDate: sql<string | null>`MAX(${sectorHeatScores.tradeDate})`,
      })
      .from(sectorHeatScores)
      .where(gt(sectorHeatScores.tradeDate, cutoff))
      .groupBy(sectorHeatScores.sectorName);
    const map = new Map<string, SectorHeatEntry>();
    for (const row of rows) {
      map.set(String(row.sectorName), {
        // 归一化：累计涨跌幅每5个百分点记1分、±7封顶（与38评分同量纲，综合分等权）
        score: normalizeHeatScore(Number(row.score) || 0),
        code: row.sectorCode ? String(row.sectorCode) : null,
        lastTradeDate: row.lastTradeDate ? String(row.lastTradeDate) : null,
      });
    }
    return map;
  }

  /**
   * 有效期窗口内最近一次打分时间（MAX(updated_at)），供前端展示"打分时间"，
   * 与大盘广度的实时"数据时间"区分，避免误以为热度是同一时刻数据。
   */
  async getHeatMeta(validDays?: number): Promise<{ lastScoredAt: string | null }> {
    const days = validDays ?? (await this.getValidDays());
    const db = getDb();
    const cutoff = sql`DATE_SUB(CURDATE(), INTERVAL ${days} DAY)`;
    const rows = await db
      .select({
        // updated_at 以 UTC 落库（mysql2 默认），展示需转北京时间 +08:00
        last: sql<string | null>`DATE_FORMAT(CONVERT_TZ(MAX(${sectorHeatScores.updatedAt}), '+00:00', '+08:00'), '%Y-%m-%d %H:%i:%s')`,
      })
      .from(sectorHeatScores)
      .where(gt(sectorHeatScores.tradeDate, cutoff));
    return { lastScoredAt: rows[0]?.last ?? null };
  }

  /**
   * 把热度分挂到概念板块列表：BK 码命中 sector_code 优先，否则板块名精确命中
   * @returns Record<conceptId, { score, lastTradeDate }>（未命中的概念不在映射内）
   */
  async attachHeat(
    concepts: Array<{ id: number; name: string; boardCode: string | null }>,
  ): Promise<Record<number, { score: number; lastTradeDate: string | null }>> {
    const heatMap = await this.getHeatMap();
    // BK 码索引（同名板块码可能为 null，仅对有码的建索引）
    const codeMap = new Map<string, { score: number; lastTradeDate: string | null }>();
    for (const [, entry] of heatMap) {
      if (entry.code && !codeMap.has(entry.code)) {
        codeMap.set(entry.code, { score: entry.score, lastTradeDate: entry.lastTradeDate });
      }
    }
    const result: Record<number, { score: number; lastTradeDate: string | null }> = {};
    for (const concept of concepts) {
      const code = String(concept.boardCode ?? '').trim().toUpperCase();
      if (code && codeMap.has(code)) {
        result[concept.id] = codeMap.get(code)!;
        continue;
      }
      const byName = heatMap.get(String(concept.name ?? '').trim());
      if (byName) result[concept.id] = { score: byName.score, lastTradeDate: byName.lastTradeDate };
    }
    return result;
  }

  /**
   * 按板块取区间内每日热度分值（trade_date -> 归一化热度分）
   * 匹配口径：BK 码优先、板块名回退（与 attachHeat 一致）
   * 单日分同样经 normalizeHeatScore 归一化（单日涨跌幅每5%记1分），
   * 与累计口径自洽：各单日归一化分之和 = 累计归一化分（封顶前）
   * @param fromDate / toDate YYYY-MM-DD（含边界）
   */
  async getDailyScores(
    sectorName: string,
    sectorCode: string | null,
    fromDate: string,
    toDate: string,
  ): Promise<Map<string, number>> {
    const name = String(sectorName || '').trim();
    if (!name) return new Map();
    const code = String(sectorCode || '').trim().toUpperCase();
    const db = getDb();
    const match = code
      ? or(eq(sectorHeatScores.sectorCode, code), eq(sectorHeatScores.sectorName, name))
      : eq(sectorHeatScores.sectorName, name);
    const rows = await db
      .select({
        tradeDate: sectorHeatScores.tradeDate,
        changePct: sectorHeatScores.changePct,
      })
      .from(sectorHeatScores)
      .where(and(gte(sectorHeatScores.tradeDate, fromDate), lte(sectorHeatScores.tradeDate, toDate), match));
    const map = new Map<string, number>();
    for (const row of rows) {
      // 单日涨跌幅归一化为分数口径，与卡片累计热度分同名同口径
      map.set(String(row.tradeDate), normalizeHeatScore(Number(row.changePct) || 0));
    }
    return map;
  }

  /**
   * 删除某板块某交易日的热度分值记录
   * 注意：sector_heat_scores 无 userId，属全市场公共数据，删除会使所有热度聚合口径同步减少该日贡献
   * @returns 删除行数
   */
  async deleteDailyScore(tradeDate: string, sectorName: string, sectorCode: string | null): Promise<number> {
    const name = String(sectorName || '').trim();
    if (!name) return 0;
    const code = String(sectorCode || '').trim().toUpperCase();
    const db = getDb();
    const match = code
      ? or(eq(sectorHeatScores.sectorCode, code), eq(sectorHeatScores.sectorName, name))
      : eq(sectorHeatScores.sectorName, name);
    const result: any = await db
      .delete(sectorHeatScores)
      .where(and(eq(sectorHeatScores.tradeDate, tradeDate), match));
    const affected = Number(result?.affectedRows ?? result?.[0]?.affectedRows ?? 0);
    logger.info(`[sectorHeat] 删除板块热度 ${name} ${tradeDate}，行数 ${affected}`);
    return affected;
  }
}

export const sectorHeatService = new SectorHeatService();
