import { eq, desc } from 'drizzle-orm';
import { logger } from '../utils/logger.js';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { chipSnapshots } from '../db/schema.js';
import { stockKlineService } from '../modules/data-fetch/providers/stockKline.provider.js';
import { stockHolderService } from '../modules/data-fetch/providers/stockHolder.provider.js';
import {
  calcChipDistribution,
  classifyStage,
  type ChipDistribution,
  type ChipStage,
} from '../utils/chipIndicators.js';

/** 日期值统一规范化为 YYYY-MM-DD（符合项目日期落库硬约束） */
function normalizeDate(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10); // 2026-03-31 或 ISO
  if (/^\d{4}\/\d{2}\/\d{2}/.test(s)) return `${s.slice(0, 4)}-${s.slice(5, 7)}-${s.slice(8, 10)}`;
  return null;
}

/** DECIMAL 列读取转 number（drizzle 默认返回 string） */
function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 筹码分布服务 — 基于腾讯日K + 东财流通股本，本地估算筹码分布并判定阶段
 * 算法说明见 utils/chipIndicators.ts（三角分布衰减近似，非官方逐价位数据）
 */

/** 筹码概览返回结构 */
export interface ChipOverview {
  code: string;
  /** 流通股本（股） */
  floatShares: number;
  /** 估算窗口（交易日数） */
  windowDays: number;
  distribution: ChipDistribution;
  stage: ChipStage | null;
}

/** 历史快照单条（按 snapshot_date 倒序返回） */
export interface ChipSnapshotHistoryRow {
  snapshotDate: string;
  windowDays: number;
  floatShares: number | null;
  currentPrice: number | null;
  avgCost: number | null;
  peakPrice: number | null;
  profitRatio: number | null;
  concentration90: number | null;
  costLow90: number | null;
  costHigh90: number | null;
  stage: { stage: string; label: string; reasons: string[]; metrics: Record<string, number> } | null;
  distribution: ChipDistribution;
  holderNum: number | null;
  holderNumChange: number | null;
  holderNumRatio: number | null;
  holderDataDate: string | null;
}

/** 东财 push2 stock/get 免鉴权 ut 参数（与 stockPrice.service 兜底源一致） */
const EASTMONEY_PUSH2_URL = 'https://push2.eastmoney.com/api/qt/stock/get';
/** 东财 push2delay 备用主机（push2 被 WAF/风控拦截时的降级，同参数同返回结构） */
const EASTMONEY_PUSH2_DELAY_URL = 'https://push2delay.eastmoney.com/api/qt/stock/get';
/** 腾讯行情引用接口（流通市值/现价兜底流通股本，GBK 文本） */
const TENCENT_QUOTE_URL = 'https://qt.gtimg.cn/q=';

/** 内存缓存 TTL：流通股本变动频率低，6 小时内无需重复请求（模式同 stockHolder） */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** 市场前缀：6/5 沪，0/3/1 深，其余北交所；沪市可转债单独归 sh */
function getMarketPrefix(stockCode: string): string {
  if (/^11[0138]/.test(stockCode)) return 'sh';
  if (/^[56]/.test(stockCode)) return 'sh';
  if (/^[013]/.test(stockCode)) return 'sz';
  return 'bj';
}

export class ChipDistributionService {
  /** 流通股本缓存：key=stockCode，value={time, shares}（null 也缓存，避免高频空请求） */
  private floatCache = new Map<string, { time: number; shares: number | null }>();

  /**
   * 请求东财 stock/get 接口获取流通股本（f85），可指定主机
   * @param host push2 / push2delay 主机
   */
  private async fetchFloatFromEastmoney(
    host: string,
    secidMarket: number,
    code: string,
  ): Promise<number | null> {
    const url =
      `${host}` +
      `?ut=fa5fd1943c7b386f172d6893dbfba10b&invt=2&fltt=2&secure=1` +
      `&fields=f57,f58,f84,f85&secid=${secidMarket}.${code}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, {
        headers: { Referer: 'https://quote.eastmoney.com/' },
        signal: controller.signal,
      });
      const json: any = await response.json();
      const shares = Number(json?.data?.f85);
      return Number.isFinite(shares) && shares > 0 ? shares : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 腾讯 qt.gtimg.cn 兜底获取流通股本：流通市值(亿)×1e8÷现价（与东财 f85 数值一致）
   * 返回文本为 GBK，但所需字段均为 ASCII 数字，按 " 分隔取行情串即可
   */
  private async fetchFloatFromTencent(code: string): Promise<number | null> {
    const url = `${TENCENT_QUOTE_URL}${getMarketPrefix(code)}${code}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, {
        headers: { Referer: 'https://gu.qq.com/' },
        signal: controller.signal,
      });
      const text = await response.text();
      const quote = text.split('"')[1];
      if (!quote) return null;
      const arr = quote.split('~');
      // 约定字段：arr[44]=流通市值(亿)，arr[3]=现价
      const floatMv = Number(arr[44]);
      const price = Number(arr[3]);
      if (!(floatMv > 0) || !(price > 0)) return null;
      return (floatMv * 1e8) / price;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 获取流通股本（多源兜底：东财 push2 → push2delay → 腾讯 qt.gtimg，实测 000063→40.28 亿股）
   * 全源失败/无数据返回 null（降级惯例）
   */
  async getFloatShares(stockCode: string): Promise<number | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) return null;

    const cached = this.floatCache.get(code);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return cached.shares;
    }

    const secidMarket = getMarketPrefix(code) === 'sh' ? 1 : 0;
    // 多源兜底：push2 被 WAF 拦截时依次降级（与大盘广度/日K 多源链一致）
    const sources: Array<{ name: string; fn: () => Promise<number | null> }> = [
      { name: '东财 push2', fn: () => this.fetchFloatFromEastmoney(EASTMONEY_PUSH2_URL, secidMarket, code) },
      { name: '东财 push2delay', fn: () => this.fetchFloatFromEastmoney(EASTMONEY_PUSH2_DELAY_URL, secidMarket, code) },
      { name: '腾讯 qt.gtimg', fn: () => this.fetchFloatFromTencent(code) },
    ];

    let result: number | null = null;
    for (const source of sources) {
      result = await source.fn();
      if (result) {
        logger.info(`获取 ${code} 流通股本成功（${source.name}）: ${result}`);
        break;
      }
    }

    this.floatCache.set(code, { time: Date.now(), shares: result });
    if (!result) {
      logger.warn(`获取 ${code} 流通股本失败（全源不可用）`);
    }
    return result;
  }

  /**
   * 获取单只股票筹码概览（分布 + 阶段判断）
   * @param stockCode 股票代码（6 位）
   * @param options.days 估算窗口（交易日数，默认 250；日K拉取 320 根预热足够）
   * @returns 概览结构；日K或流通股本缺失返回 null（前端展示空态）
   */
  async getChipOverview(
    stockCode: string,
    options: { days?: number } = {},
  ): Promise<ChipOverview | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`筹码概览请求跳过：无效代码 ${stockCode}`);
      return null;
    }
    const days = Math.min(Math.max(Number(options.days) || 250, 120), 320);

    // 并行拉日K与流通股本，任一缺失即降级返回 null
    const [klines, floatShares] = await Promise.all([
      stockKlineService.getDailyKline(code, 320).catch((e: any) => {
        logger.warn(`筹码概览日K拉取失败 ${code}: ${e?.message || e}`);
        return [] as Awaited<ReturnType<typeof stockKlineService.getDailyKline>>;
      }),
      this.getFloatShares(code),
    ]);

    if (!klines.length || !floatShares) {
      logger.warn(`筹码概览数据不足 ${code}: 日K ${klines.length} 根 / 流通股本 ${floatShares}`);
      return null;
    }

    const rawWindow = klines.slice(-days);
    // 现价取日K最新收盘（前复权口径，与成本价参考线一致）
    const currentPrice = Number(rawWindow[rawWindow.length - 1]?.close);
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

    // 腾讯日K volume 单位为「手」（实测 000063 换手率与东财 f8 一致），换算为股后再算换手衰减
    const window = rawWindow.map((k) => ({ ...k, volume: (Number(k.volume) || 0) * 100 }));

    const distribution = calcChipDistribution(window, floatShares, currentPrice);
    if (!distribution) return null;

    const stage = classifyStage(window, floatShares, distribution);
    const overview: ChipOverview = { code, floatShares, windowDays: window.length, distribution, stage };

    // 打开卡片即自动保存当天快照（含股东户数）；being best-effort，异步写库不阻塞接口返回
    const snapshotDate =
      normalizeDate(rawWindow[rawWindow.length - 1]?.date) || normalizeDate(new Date());
    if (snapshotDate) {
      void this.saveSnapshot(code, snapshotDate, overview).catch((e: any) => {
        logger.warn(`筹码快照落库失败 ${code}@${snapshotDate}: ${e?.message || e}`);
      });
    }

    return overview;
  }

  /**
   * 拉取东财最新披露期股东户数（best-effort：失败返回 null，不阻断快照保存）
   * @returns {holderNum, changeNum, changeRatio, endDate} | null
   */
  private async fetchHolderInfo(code: string): Promise<{
    holderNum: number | null;
    changeNum: number | null;
    changeRatio: number | null;
    endDate: string | null;
  } | null> {
    try {
      const trend = await stockHolderService.getHolderTrend(code);
      const latest = trend?.latest;
      if (!latest) return null;
      return {
        holderNum: latest.holderNum ?? null,
        changeNum: latest.changeNum ?? null,
        changeRatio: latest.changeRatio ?? null,
        endDate: latest.endDate ?? null,
      };
    } catch (e: any) {
      logger.warn(`获取 ${code} 股东户数失败: ${e?.message || e}`);
      return null;
    }
  }

  /**
   * 保存/更新当日筹码快照（按 stock_code+snapshot_date 幂等 upsert）
   * @param snapshotDate YYYY-MM-DD
   */
  private async saveSnapshot(
    code: string,
    snapshotDate: string,
    overview: ChipOverview,
  ): Promise<void> {
    const holder = await this.fetchHolderInfo(code);
    const db = getDb();
    const { distribution, stage } = overview;
    const values = {
      uuid: generateUuid(),
      stockCode: code,
      stockName: null,
      snapshotDate,
      windowDays: overview.windowDays,
      floatShares: overview.floatShares,
      currentPrice: distribution.currentPrice,
      avgCost: distribution.avgCost,
      peakPrice: distribution.peakPrice,
      profitRatio: distribution.profitRatio,
      concentration90: distribution.concentration90,
      costLow90: distribution.costLow90,
      costHigh90: distribution.costHigh90,
      stage: stage?.stage ?? null,
      stageLabel: stage?.label ?? null,
      stageReasons: stage?.reasons ?? null,
      stageMetrics: (stage?.metrics as Record<string, number>) ?? null,
      distribution,
      holderNum: holder?.holderNum ?? null,
      holderNumChange: holder?.changeNum ?? null,
      holderNumRatio: holder?.changeRatio ?? null,
      holderDataDate: holder?.endDate ?? null,
    };
    await db
      .insert(chipSnapshots)
      .values(values as any)
      .onDuplicateKeyUpdate({
        set: {
          stockName: null,
          windowDays: overview.windowDays,
          floatShares: overview.floatShares,
          currentPrice: distribution.currentPrice,
          avgCost: distribution.avgCost,
          peakPrice: distribution.peakPrice,
          profitRatio: distribution.profitRatio,
          concentration90: distribution.concentration90,
          costLow90: distribution.costLow90,
          costHigh90: distribution.costHigh90,
          stage: stage?.stage ?? null,
          stageLabel: stage?.label ?? null,
          stageReasons: stage?.reasons ?? null,
          stageMetrics: (stage?.metrics as Record<string, number>) ?? null,
          distribution,
          holderNum: holder?.holderNum ?? null,
          holderNumChange: holder?.changeNum ?? null,
          holderNumRatio: holder?.changeRatio ?? null,
          holderDataDate: holder?.endDate ?? null,
          updatedAt: new Date(),
        } as any,
      });
  }

  /**
   * 查询某股票的历史筹码快照（按 snapshot_date 倒序）
   */
  async getChipHistory(stockCode: string, limit = 20): Promise<ChipSnapshotHistoryRow[]> {
    const n = Math.min(Math.max(Number(limit) || 20, 1), 90);
    const db = getDb();
    const rows = await db
      .select()
      .from(chipSnapshots)
      .where(eq(chipSnapshots.stockCode, stockCode))
      .orderBy(desc(chipSnapshots.snapshotDate))
      .limit(n);
    return rows.map((r) => ({
      snapshotDate: r.snapshotDate,
      windowDays: r.windowDays,
      floatShares: r.floatShares,
      currentPrice: toNum(r.currentPrice),
      avgCost: toNum(r.avgCost),
      peakPrice: toNum(r.peakPrice),
      profitRatio: toNum(r.profitRatio),
      concentration90: toNum(r.concentration90),
      costLow90: toNum(r.costLow90),
      costHigh90: toNum(r.costHigh90),
      stage: r.stage
        ? {
            stage: r.stage,
            label: r.stageLabel || r.stage,
            reasons: (r.stageReasons as string[]) || [],
            metrics: (r.stageMetrics as Record<string, number>) || {},
          }
        : null,
      distribution: r.distribution as ChipDistribution,
      holderNum: r.holderNum,
      holderNumChange: r.holderNumChange,
      holderNumRatio: toNum(r.holderNumRatio),
      holderDataDate: r.holderDataDate,
    }));
  }
}

export const chipDistributionService = new ChipDistributionService();
