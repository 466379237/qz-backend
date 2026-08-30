import { eq, and, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool } from '../db/schema.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { watchlistService } from './watchlist.service.js';

/**
 * 首页聚合数据服务
 * 聚合待办计划、持有中、来源占比、关注股票等数据，供 /home 首页一次请求展示
 */
export class HomeService {

  /**
   * 获取首页聚合数据
   */
  async getOverview(userId: number) {
    const [pendingPlans, holdingData, watchStocks] = await Promise.all([
      this.getPendingPlans(userId),
      this.getHoldingsData(userId),
      this.getWatchStocks(userId),
    ]);

    return {
      pendingPlans,
      holdings: holdingData.holdings,
      sourceRatios: holdingData.sourceRatios,
      watchStocks,
    };
  }

  /**
   * 待办计划（status=PENDING，未来7天，最多 10 条）
   */
  private async getPendingPlans(userId: number): Promise<any[]> {
    const now = new Date();

    // 时间窗口：今天(含) ~ 今天+7天(含)；日期为 YYYY-MM-DD，字符串字典序即日期顺序
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const end = new Date(now);
    end.setDate(end.getDate() + 7);
    const todayStr = fmt(now);
    const endStr = fmt(end);

    // 按日期范围查询（不再按"本周"圈定，避免下周7天内的计划被漏掉）
    const result = await weeklyPlanService.getWeeklyPlans(userId, {
      status: 'PENDING',
      startDate: todayStr,
      endDate: endStr,
      pageSize: 100,
    });

    // 兜底过滤：planDate 统一归一化为本地 YYYY-MM-DD 后再比较
    // （date 模式列返回 Date 对象，直接 String() 会变成 "Mon Aug 24..." 导致日期比较失真）
    const normalize = (v: unknown): string => {
      if (!v) return '';
      if (v instanceof Date) return fmt(v);
      const s = String(v);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const d = new Date(s);
      return isNaN(d.getTime()) ? s : fmt(d);
    };
    const upcoming = result.list.filter((p) => {
      const d = normalize(p.planDate);
      return d >= todayStr && d <= endStr;
    });

    // 排序：优先级从高到低（1高→2中→3低，缺失按中）；同优先级内日期升序（越近越靠前）
    upcoming.sort((a, b) => {
      const pa = a.priority == null ? 2 : Number(a.priority);
      const pb = b.priority == null ? 2 : Number(b.priority);
      if (pa !== pb) return pa - pb;
      return normalize(a.planDate) < normalize(b.planDate) ? -1 : 1;
    });

    return upcoming.slice(0, 10);
  }

  /**
   * 持有中汇总 + 来源占比（口径：stock_pool.quantity > 0，与 /holdings 一致）
   */
  private async getHoldingsData(userId: number) {
    const db = getDb();

    // 一次查询当前持仓，同时计算汇总与来源占比
    const records = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        quantity: stockPool.quantity,
        costPrice: stockPool.costPrice,
        latestPrice: stockPool.latestPrice,
        marketValue: stockPool.marketValue,
        unrealizedPnl: stockPool.unrealizedPnl,
        pnlRatio: stockPool.pnlRatio,
        stockSource: stockPool.stockSource,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        sql`${stockPool.quantity} > 0`,
        isNull(stockPool.deletedAt),
      ));

    // ---- 持有中汇总 ----
    let count = 0;
    let totalMarketValue = 0;
    let totalPnl = 0;
    let totalCost = 0;

    const list = records
      .map(r => {
        const marketValue = Number(r.marketValue) || 0;
        const pnl = Number(r.unrealizedPnl) || 0;
        const cost = (Number(r.quantity) || 0) * (Number(r.costPrice) || 0);
        return {
          stockCode: r.stockCode,
          stockName: r.stockName,
          securityType: r.securityType || 'STOCK',
          latestPrice: Number(r.latestPrice) || 0,
          unrealizedPnl: pnl,
          pnlRatio: Number(r.pnlRatio) || 0,
          _marketValue: marketValue,
          _totalCost: cost,
        };
      })
      .slice(0, 10);

    for (const r of records) {
      count += 1;
      totalMarketValue += Number(r.marketValue) || 0;
      totalPnl += Number(r.unrealizedPnl) || 0;
      totalCost += (Number(r.quantity) || 0) * (Number(r.costPrice) || 0);
    }

    const holdings = {
      count,
      totalMarketValue: Math.round(totalMarketValue * 100) / 100,
      totalPnl: Math.round(totalPnl * 100) / 100,
      totalPnlRatio: totalCost > 0 ? Math.round((totalPnl / totalCost) * 10000) / 100 : 0,
      list,
    };

    // ---- 来源占比（按持仓只数） ----
    const sourceCountMap = new Map<string, number>();
    for (const r of records) {
      const source = r.stockSource || 'UNKNOWN';
      sourceCountMap.set(source, (sourceCountMap.get(source) || 0) + 1);
    }

    const selfSelectCount = sourceCountMap.get('SELF_SELECT') || 0;
    const selfSelectRatio = count > 0 ? Math.round((selfSelectCount / count) * 10000) / 10000 : 0;
    const sourceStats = Array.from(sourceCountMap.entries()).map(([source, c]) => ({
      source,
      count: c,
    }));

    const sourceRatios = {
      selfSelectRatio,
      channelRatio: Math.round((1 - selfSelectRatio) * 10000) / 10000,
      sourceStats,
    };

    return { holdings, sourceRatios };
  }

  /**
   * 关注列表 WATCHING 状态的股票（最多 10 条）
   */
  private async getWatchStocks(userId: number): Promise<any[]> {
    const list = (await watchlistService.getList(userId, 'WATCHING')) as any[];
    return list.slice(0, 10).map((item: any) => ({
      id: item.id,
      stockCode: item.stockCode,
      stockName: item.stockName,
      status: item.status,
      dkStatus: item.dkStatus || null,
      bollStatus: item.bollStatus || null,
      aiSummary: item.aiSummary || '',
      evaluatedAt: item.evaluatedAt || null,
    }));
  }
}

export const homeService = new HomeService();
