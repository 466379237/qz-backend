import { eq, and, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { quoteScheduler } from '../modules/data-fetch/providers/quoteScheduler.js';
import { DOT_WATCH_PRIORITY } from '../constants/doTParams.js';
import { roundPriceByType } from '../utils/securityType.js';
import { toBeijingIso } from '../config/timezone.js';

/** 触发阈值：价差百分比 <= 0.5% 判定为触发（与需求一致） */
export const GRID_TRIGGER_PCT = 0.5;

/** 网格信号类型 */
export type GridTriggerType = 'buy' | 'sell';

/** 单只被监控股票的信号结果 */
export interface GridMonitorSignal {
  stockCode: string;
  stockName: string;
  price: number | null;
  nextBuyPrice: number | null;
  nextSellPrice: number | null;
  buyDiffPct: number | null;
  sellDiffPct: number | null;
  triggers: GridTriggerType[];
}

/** 一轮监控汇总 */
export interface GridMonitorRunResult {
  monitoredCount: number;
  priceFetched: number;
  buyCount: number;
  sellCount: number;
  checkedAt: string;
}

/**
 * 首页网格交易监控服务
 *
 * 职责分两块：
 * 1. run()：每分钟由调度器调用，遍历「当前持仓且配置网格」的股票，
 *    计算并落库「即将买入价/即将卖出价」，经 quoteScheduler 统一取实时价后按 |价差| ≤ 0.5% 判定触发标记，
 *    结果持久化到 stock_pool 的 grid_monitor_* 列。
 *    行情以 POOL 优先级订阅，stale/缺失一律视为无有效价，不用旧价误报。
 * 2. getSignals()：读取接口，供首页卡片消费（读已落库列，零额外计算）。
 *
 * 档位语义（与前端 gridTradingDict 一致）：gridTrading = "涨/卖%/跌/买%"，斜杠前=卖，斜杠后=买；
 * 即将卖出价 = base × (1 + 卖%/100)；即将买入价 = base × (1 − 买%/100)。
 */
export class GridTradingMonitorService {
  /**
   * 解析 gridTrading 档位字符串 "卖%/买%"
   * @returns { sell, buy } 数值，任一缺失/非法返回 null
   */
  splitGridTrading(value: unknown): { sell: number; buy: number } | null {
    if (value == null || value === '') return null;
    const parts = String(value).split('/');
    if (parts.length < 2) return null;
    const sell = Number(parts[0]);
    const buy = Number(parts[1]);
    if (!Number.isFinite(sell) || !Number.isFinite(buy)) return null;
    return { sell, buy };
  }

  /**
   * 查询所有「当前持仓（quantity>0）且未逻辑删除」的网格监控候选股
   * 网格交易有效性（基准价>0 且档位可解析）在 JS 侧过滤
   */
  private async getEligibleStocks() {
    const db = getDb();
    return db
      .select({
        id: stockPool.id,
        userId: stockPool.userId,
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        gridBasePrice: stockPool.gridBasePrice,
        gridTrading: stockPool.gridTrading,
      })
      .from(stockPool)
      .where(and(
        sql`${stockPool.quantity} > 0`,
        isNull(stockPool.deletedAt),
      ));
  }

  /**
   * 执行一轮网格监控：计算目标价 + 批量取实时价 + 判定触发 + 落库
   */
  async run(): Promise<GridMonitorRunResult> {
    const db = getDb();
    const rows = await this.getEligibleStocks();
    const now = new Date();

    // 过滤出可计算目标价的监控股，构造 { id, code, name, sell, buy, nextSellPrice, nextBuyPrice }
    const targets: Array<{
      id: number;
      code: string;
      name: string;
      sell: number;
      buy: number;
      nextSellPrice: number;
      nextBuyPrice: number;
    }> = [];
    for (const r of rows) {
      const base = Number(r.gridBasePrice);
      if (!(base > 0)) continue;
      const tier = this.splitGridTrading(r.gridTrading);
      if (!tier) continue;
      const nextSellPrice = base * (1 + tier.sell / 100);
      const nextBuyPrice = base * (1 - tier.buy / 100);
      // 两价任一非法（如买档 >= 100%）的股票跳过，避免落库脏价
      if (!Number.isFinite(nextSellPrice) || !Number.isFinite(nextBuyPrice) || nextSellPrice <= 0 || nextBuyPrice <= 0) continue;
      targets.push({
        id: r.id,
        code: r.stockCode,
        name: r.stockName,
        sell: tier.sell,
        buy: tier.buy,
        nextSellPrice,
        nextBuyPrice,
      });
    }

    if (!targets.length) {
      logger.info(`网格交易监控：无符合条件的持仓，跳过（本轮 monitored=0）`);
      return { monitoredCount: 0, priceFetched: 0, buyCount: 0, sellCount: 0, checkedAt: toBeijingIso(now) };
    }

    // 统一走 quoteScheduler：单飞/TTL/退避/同 tick 合并；stale 或缺失一律不触发
    // maxCodes 传本轮网格标的数，避免默认 50 截断导致部分持仓不再更新监控列
    const schedule = await quoteScheduler.getQuotes(
      targets.map((t) => ({ code: t.code, priority: DOT_WATCH_PRIORITY.POOL })),
      Math.max(targets.length, 1),
    );

    let buyCount = 0;
    let sellCount = 0;
    let priceFetched = 0;

    for (const t of targets) {
      const quote = schedule.quotes.get(t.code);
      const price = quote && !quote.stale && quote.price > 0 ? quote.price : null;
      const triggers: GridTriggerType[] = [];

      // 取价失败或行情 stale：仅更新目标价 + 清空触发标记，避免误报
      if (price == null) {
        await db
          .update(stockPool)
          .set({
            gridNextBuyPrice: roundPriceByType(t.nextBuyPrice, t.code),
            gridNextSellPrice: roundPriceByType(t.nextSellPrice, t.code),
            gridMonitorPrice: null,
            gridMonitorBuyTrigger: false,
            gridMonitorSellTrigger: false,
            gridMonitorAt: now,
          })
          .where(eq(stockPool.id, t.id));
        continue;
      }

      priceFetched += 1;
      const buyDiffPct = Math.abs(price - t.nextBuyPrice) / t.nextBuyPrice * 100;
      const sellDiffPct = Math.abs(price - t.nextSellPrice) / t.nextSellPrice * 100;
      const buyTrigger = buyDiffPct <= GRID_TRIGGER_PCT;
      const sellTrigger = sellDiffPct <= GRID_TRIGGER_PCT;
      if (buyTrigger) {
        buyCount += 1;
        triggers.push('buy');
      }
      if (sellTrigger) {
        sellCount += 1;
        triggers.push('sell');
      }

      await db
        .update(stockPool)
        .set({
          gridNextBuyPrice: roundPriceByType(t.nextBuyPrice, t.code),
          gridNextSellPrice: roundPriceByType(t.nextSellPrice, t.code),
          gridMonitorPrice: roundPriceByType(price, t.code),
          gridMonitorBuyTrigger: buyTrigger,
          gridMonitorSellTrigger: sellTrigger,
          gridMonitorAt: now,
        })
        .where(eq(stockPool.id, t.id));

      if (triggers.length) {
        logger.info(
          `网格交易信号: ${t.code}(${t.name}) 实时价=${price} 即将买=${roundPriceByType(t.nextBuyPrice, t.code)}(差${buyDiffPct.toFixed(2)}%) 即将卖=${roundPriceByType(t.nextSellPrice, t.code)}(差${sellDiffPct.toFixed(2)}%) 触发[${triggers.join(',')}]`,
        );
      }
    }

    logger.info(
      `网格交易监控完成: monitored=${targets.length}, 取价=${priceFetched}, 买入触发=${buyCount}, 卖出触发=${sellCount}, ` +
      `行情[fetched=${schedule.fetched}, cached=${schedule.cached}, backoff=${schedule.backoff}, truncated=${schedule.truncated}, failed=${schedule.failed}]`,
    );
    return {
      monitoredCount: targets.length,
      priceFetched,
      buyCount,
      sellCount,
      checkedAt: toBeijingIso(now),
    };
  }

  /**
   * 读取某用户的网格监控信号（读已落库列，零额外计算）
   * @param triggerOnly true 仅返回有触发信号的股票；false 返回全部监控标的
   */
  async getSignals(userId: number, triggerOnly: boolean): Promise<{
    checkedAt: string | null;
    monitored: GridMonitorSignal[];
    summary: { monitoredCount: number; buyCount: number; sellCount: number };
  }> {
    const db = getDb();
    const rows = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        gridMonitorPrice: stockPool.gridMonitorPrice,
        gridNextBuyPrice: stockPool.gridNextBuyPrice,
        gridNextSellPrice: stockPool.gridNextSellPrice,
        gridMonitorBuyTrigger: stockPool.gridMonitorBuyTrigger,
        gridMonitorSellTrigger: stockPool.gridMonitorSellTrigger,
        gridMonitorAt: stockPool.gridMonitorAt,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        sql`${stockPool.quantity} > 0`,
        isNull(stockPool.deletedAt),
        // 已配置网格（有基准价且档位可解析）才有监控意义
        sql`${stockPool.gridBasePrice} IS NOT NULL AND ${stockPool.gridTrading} IS NOT NULL`,
      ));

    const monitored: GridMonitorSignal[] = [];
    let buyCount = 0;
    let sellCount = 0;
    let maxAt: string | null = null;

    for (const r of rows) {
      const price = r.gridMonitorPrice != null ? Number(r.gridMonitorPrice) : null;
      const nextBuy = r.gridNextBuyPrice != null ? Number(r.gridNextBuyPrice) : null;
      const nextSell = r.gridNextSellPrice != null ? Number(r.gridNextSellPrice) : null;
      const buyTrig = r.gridMonitorBuyTrigger === true;
      const sellTrig = r.gridMonitorSellTrigger === true;
      if (buyTrig) buyCount += 1;
      if (sellTrig) sellCount += 1;
      const buyDiffPct = price != null && nextBuy ? Math.abs(price - nextBuy) / nextBuy * 100 : null;
      const sellDiffPct = price != null && nextSell ? Math.abs(price - nextSell) / nextSell * 100 : null;
      const triggers: GridTriggerType[] = [];
      if (buyTrig) triggers.push('buy');
      if (sellTrig) triggers.push('sell');
      if (triggerOnly && !triggers.length) continue;

      const at = toBeijingIso(r.gridMonitorAt);
      if (at && (!maxAt || at > maxAt)) maxAt = at;

      monitored.push({
        stockCode: r.stockCode,
        stockName: r.stockName,
        price: price != null ? Math.round(price * 1000) / 1000 : null,
        nextBuyPrice: nextBuy != null ? Math.round(nextBuy * 1000) / 1000 : null,
        nextSellPrice: nextSell != null ? Math.round(nextSell * 1000) / 1000 : null,
        buyDiffPct: buyDiffPct != null ? Math.round(buyDiffPct * 100) / 100 : null,
        sellDiffPct: sellDiffPct != null ? Math.round(sellDiffPct * 100) / 100 : null,
        triggers,
      });
    }

    return {
      checkedAt: maxAt,
      monitored,
      summary: { monitoredCount: rows.length, buyCount, sellCount },
    };
  }
}

export const gridTradingMonitorService = new GridTradingMonitorService();