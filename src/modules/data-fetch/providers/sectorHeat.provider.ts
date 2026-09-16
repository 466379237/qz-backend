import { gt, sql } from 'drizzle-orm';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { sectorHeatScores } from '../../../db/schema.js';
import { sysConfigService } from '../../../services/sysConfig.service.js';
import { logger } from '../../../utils/logger.js';

/** 有效期配置缺失/非法时的兜底天数 */
const VALID_DAYS_FALLBACK = 16;
/** 有效期配置 sys_configs key */
const VALID_DAYS_CONFIG_KEY = 'sector_heat_valid_days';
/** 每日记录涨幅前 N + 跌幅前 N */
const TOP_N = 10;

/** 当日打分条目（分值=当日涨跌幅百分比，涨正跌负） */
export interface SectorDailyScoreItem {
  name: string;
  code: string | null;
  changePct: number;
}

/** 板块热度聚合结果 */
export interface SectorHeatEntry {
  score: number;
  code: string | null;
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
 * 热度总分 = 有效期窗口（sector_heat_valid_days，默认16天）内分值之和，可为负
 */
export class SectorHeatService {
  /** 读取有效期天数（非法/缺失回退 16） */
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
   * 有效期窗口内板块热度聚合：SUM(change_pct) GROUP BY sector_name
   * @param validDays 缺省读配置（兜底16）
   * @returns Map<板块名, {score, code}>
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
      })
      .from(sectorHeatScores)
      .where(gt(sectorHeatScores.tradeDate, cutoff))
      .groupBy(sectorHeatScores.sectorName);
    const map = new Map<string, SectorHeatEntry>();
    for (const row of rows) {
      map.set(String(row.sectorName), {
        score: Number(row.score) || 0,
        code: row.sectorCode ? String(row.sectorCode) : null,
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
   * @returns Record<conceptId, 热度分>（未命中的概念不在映射内）
   */
  async attachHeat(concepts: Array<{ id: number; name: string; boardCode: string | null }>): Promise<Record<number, number>> {
    const heatMap = await this.getHeatMap();
    // BK 码索引（同名板块码可能为 null，仅对有码的建索引）
    const codeMap = new Map<string, number>();
    for (const [, entry] of heatMap) {
      if (entry.code && !codeMap.has(entry.code)) codeMap.set(entry.code, entry.score);
    }
    const result: Record<number, number> = {};
    for (const concept of concepts) {
      const code = String(concept.boardCode ?? '').trim().toUpperCase();
      if (code && codeMap.has(code)) {
        result[concept.id] = codeMap.get(code)!;
        continue;
      }
      const byName = heatMap.get(String(concept.name ?? '').trim());
      if (byName) result[concept.id] = byName.score;
    }
    return result;
  }
}

export const sectorHeatService = new SectorHeatService();
